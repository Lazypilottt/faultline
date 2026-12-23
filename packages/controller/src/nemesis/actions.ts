import { faultableRoles, type FaultableRole, type FaultEvent } from '@faultline/protocol';
import type Docker from 'dockerode';
import type { Cluster } from '../cluster.ts';
import {
  clockFile,
  diskService,
  downFile,
  fillFile,
  isSupervised,
  pidFile,
  proxyService,
} from '../overlays.ts';
import { byRun, exec, roleLabel, runLabel, serviceLabel } from '../docker.ts';
import { until } from '../util.ts';

/**
 * The only way the nemesis gets hold of a container. The checks run on live
 * container state immediately before every action, not once at the start.
 */
export async function faultTarget(cluster: Cluster, name: string): Promise<Docker.Container> {
  const container = await cluster.container(name);
  const info = await container.inspect();
  const refuse = (why: string) => {
    throw new Error(`the nemesis refuses to touch ${name}: ${why}`);
  };
  if (info.Config.Labels[runLabel] !== cluster.runId) refuse('it does not belong to this run');
  const role = info.Config.Labels[roleLabel];
  if (!faultableRoles.includes(role as FaultableRole)) refuse(`its role is "${role}"`);
  const host = info.HostConfig;
  if (host.Privileged) refuse('it is privileged');
  // `kill -1` in a shared PID namespace would hit processes outside the container.
  if (host.PidMode) refuse('it shares a PID namespace');
  if (/^(host|container:)/.test(host.NetworkMode ?? '')) refuse('it shares a network namespace');
  return container;
}

async function mustExec(container: Docker.Container, script: string): Promise<void> {
  const { code, output } = await exec(container, ['sh', '-c', script]);
  if (code !== 0) throw new Error(`"${script}" exited with ${code}: ${output.trim()}`);
}

const isRunning = async (container: Docker.Container) => (await container.inspect()).State.Running;

/** Under the supervisor, a process can be down while its container is still there. */
const supervised = async (container: Docker.Container) =>
  isSupervised((await container.inspect()).Config.Entrypoint as string[] | null);

const keepDown = (container: Docker.Container) => mustExec(container, `touch ${downFile}`);

const processEnded = (container: Docker.Container, timeoutMs: number) =>
  until(
    'the process to end',
    timeoutMs,
    async () => (await exec(container, ['sh', '-c', `kill -0 $(cat ${pidFile})`])).code !== 0,
    undefined,
    50,
  );

/** Kill every process in the container except its init, which then exits by itself. */
async function kill(container: Docker.Container): Promise<void> {
  if (await supervised(container)) {
    await keepDown(container);
    await exec(container, ['sh', '-c', 'kill -KILL -1']);
    await processEnded(container, 5000);
    return;
  }
  await exec(container, ['sh', '-c', 'kill -KILL -1']).catch(() => undefined);
  await until('the container to die', 2000, async () => !(await isRunning(container)), undefined, 50).catch(
    () => container.kill({ signal: 'SIGKILL' }),
  );
  await until('the container to die', 5000, async () => !(await isRunning(container)), undefined, 50);
}

/** Shut down cleanly, the way `docker stop` asks for it. */
async function stop(container: Docker.Container): Promise<void> {
  if (!(await supervised(container))) {
    await container.stop({ t: 10 });
    return;
  }
  // The type definitions do not know this field.
  const { StopSignal } = (await container.inspect()).Config as { StopSignal?: string };
  const signal = (StopSignal ?? 'TERM').replace(/^SIG/, '');
  await keepDown(container);
  await mustExec(container, `kill -${signal} $(cat ${pidFile})`);
  await processEnded(container, 10_000).catch(() => kill(container));
}

/** Docker's own verdict lags behind. Under the supervisor it even stays "healthy" while the process is down. */
async function passesHealthcheck(container: Docker.Container): Promise<boolean> {
  const { State, Config } = await container.inspect();
  const [kind, ...test] = Config.Healthcheck?.Test ?? [];
  if (!State.Running) return false;
  if (kind !== 'CMD' && kind !== 'CMD-SHELL') return true;
  return (await exec(container, kind === 'CMD' ? test : ['sh', '-c', test[0]!])).code === 0;
}

async function startAndWait(container: Docker.Container): Promise<void> {
  if (!(await isRunning(container))) await container.start();
  if (await supervised(container)) {
    await mustExec(container, `rm -f ${downFile}`);
    await until('the process to be healthy', 90_000, () => passesHealthcheck(container));
    return;
  }
  await until('the container to be healthy', 90_000, async () => {
    const { State } = await container.inspect();
    return State.Running && (!State.Health || State.Health.Status === 'healthy');
  });
}

const pause = (container: Docker.Container) => mustExec(container, 'kill -STOP -1');
const resume = (container: Docker.Container) => mustExec(container, 'kill -CONT -1');

/** Addresses of every node outside `inside`, on every network but the witness's own. */
async function outsideAddresses(cluster: Cluster, inside: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of await cluster.docker.listContainers({ filters: byRun(cluster.runId) })) {
    if (inside.includes(c.Labels[serviceLabel]!) || c.Labels[roleLabel] === 'witness') continue;
    for (const [network, { IPAddress }] of Object.entries(c.NetworkSettings.Networks)) {
      if (IPAddress && network !== `${cluster.runId}_witness`) out.push(IPAddress);
    }
  }
  return out;
}

/** Drop packets both ways, inside the container's own network namespace. */
async function cut(container: Docker.Container, addresses: readonly string[]): Promise<void> {
  if (addresses.length === 0) throw new Error('there is nobody to be partitioned from');
  await mustExec(
    container,
    [
      'set -e',
      'iptables -w -N FAULTLINE 2>/dev/null || iptables -w -F FAULTLINE',
      ...['INPUT', 'OUTPUT'].map(
        (chain) => `iptables -w -C ${chain} -j FAULTLINE 2>/dev/null || iptables -w -I ${chain} -j FAULTLINE`,
      ),
      ...addresses.flatMap((a) => [
        `iptables -w -A FAULTLINE -s ${a} -j DROP`,
        `iptables -w -A FAULTLINE -d ${a} -j DROP`,
      ]),
    ].join('\n'),
  );
}

const reconnect = (container: Docker.Container) =>
  mustExec(container, 'if iptables -w -L FAULTLINE -n >/dev/null 2>&1; then iptables -w -F FAULTLINE; fi');

/** A part that Faultline added to the cluster for its faults, such as the proxy. Never killed or cut off. */
async function helper(cluster: Cluster, name: string): Promise<Docker.Container> {
  const container = await cluster.container(name);
  const labels = (await container.inspect()).Config.Labels;
  if (labels[runLabel] !== cluster.runId || labels[roleLabel] !== 'helper') {
    throw new Error(`${name} is not a helper of this run`);
  }
  return container;
}

/** Fake the wall clock inside one container. The host's clock is never touched. */
function skewClock(container: Docker.Container, params: Record<string, number>): Promise<void> {
  const { offsetMs = 0, ratePercent = 100 } = params;
  const offset = `${offsetMs < 0 ? '-' : '+'}${Math.abs(offsetMs) / 1000}`;
  const spec = ratePercent === 100 ? offset : `${offset} x${ratePercent / 100}`;
  // Renamed into place, so that no process ever reads half a file.
  return mustExec(container, `echo '${spec}' > ${clockFile}.new && mv ${clockFile}.new ${clockFile}`);
}

const resetClock = (container: Docker.Container) => mustExec(container, `rm -f ${clockFile}`);

async function toxiproxy(cluster: Cluster, path: string, body?: object): Promise<void> {
  await helper(cluster, proxyService);
  const port = await cluster.hostPort(proxyService, 8474);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'DELETE',
    ...(body && { body: JSON.stringify(body) }),
    // Changing an upstream waits for the old connections to close.
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`the proxy answered ${response.status}: ${await response.text()}`);
}

async function slowDown(cluster: Cluster, target: string, params: Record<string, number>): Promise<void> {
  const { latencyMs = 0, jitterMs = 0, kilobytesPerSec } = params;
  for (const stream of ['upstream', 'downstream']) {
    const add = (type: string, attributes: object) =>
      toxiproxy(cluster, `/proxies/${target}/toxics`, {
        name: `${type}-${stream}`,
        type,
        stream,
        attributes,
      });
    // Half in each direction, so that a round trip takes `latencyMs` longer.
    await add('latency', { latency: Math.round(latencyMs / 2), jitter: Math.round(jitterMs / 2) });
    if (kilobytesPerSec) await add('bandwidth', { rate: kilobytesPerSec });
  }
}

async function speedUp(cluster: Cluster, target: string): Promise<void> {
  await helper(cluster, proxyService);
  const port = await cluster.hostPort(proxyService, 8474);
  const response = await fetch(`http://127.0.0.1:${port}/proxies/${target}/toxics`);
  const toxics = (await response.json()) as { name: string }[];
  for (const { name } of toxics) await toxiproxy(cluster, `/proxies/${target}/toxics/${name}`);
}

/** Bring every proxy back up and take all slowness away. */
const clearProxy = (cluster: Cluster) => toxiproxy(cluster, '/reset', {});

/** `dd` stops with an error once the disk is full, which is the point. */
async function fillDisk(cluster: Cluster): Promise<void> {
  const container = await helper(cluster, diskService);
  await exec(container, ['dd', 'if=/dev/zero', `of=${fillFile}`, 'bs=64k']);
  const { output } = await exec(container, ['sh', '-c', "df -k /data | awk 'END { print $4 }'"]);
  // The database may free a little by itself in between.
  if (!(Number(output) < 1024)) throw new Error(`the disk still has ${output.trim()} KB free`);
}

const freeDisk = async (cluster: Cluster) =>
  mustExec(await helper(cluster, diskService), `rm -f ${fillFile}`);

async function sql(container: Docker.Container, query: string): Promise<string> {
  const { code, output } = await exec(container, ['psql', '-U', 'postgres', '-Atqc', query]);
  if (code !== 0) throw new Error(`"${query}" failed: ${output.trim()}`);
  return output.trim();
}

/** Kill the primary, promote the standby, and send clients there. */
async function failOver(cluster: Cluster, names: readonly string[]): Promise<void> {
  const nodes = await Promise.all(
    names.map(async (name) => {
      const container = await faultTarget(cluster, name);
      return { name, container, standby: await sql(container, 'select pg_is_in_recovery()') };
    }),
  );
  const primary = nodes.find((n) => n.standby === 'f');
  const standby = nodes.find((n) => n.standby === 't');
  if (!primary || !standby) throw new Error('there is no primary with a standby');
  await kill(primary.container);
  await sql(standby.container, 'select pg_promote()');
  // Alone for now, so it must not wait for a standby before it confirms a commit.
  await sql(standby.container, 'alter system reset synchronous_standby_names');
  await sql(standby.container, 'select pg_reload_conf()');
  const [proxied] = cluster.nodes.filter((n) => n.proxied);
  const upstream = `${cluster.runId}-${standby.name}-1:5432`;
  await toxiproxy(cluster, `/proxies/${proxied!.name}`, { upstream });
}

/** Bring the failed node back as a standby, and wait until the pair is in sync again. */
async function rejoin(cluster: Cluster, names: readonly string[]): Promise<void> {
  await each(cluster, names, startAndWait);
  await until('the standby to be in sync', 60_000, async () => {
    for (const name of names) {
      const state = await sql(await faultTarget(cluster, name), 'select sync_state from pg_stat_replication');
      if (state === 'sync' || state === 'quorum') return true;
    }
    return false;
  });
}

const each = (cluster: Cluster, names: readonly string[], act: (c: Docker.Container) => Promise<unknown>) =>
  Promise.all(names.map(async (name) => act(await faultTarget(cluster, name))));

export async function apply(cluster: Cluster, event: FaultEvent): Promise<void> {
  switch (event.type) {
    case 'kill':
      await each(cluster, event.targets, kill);
      return;
    case 'pause':
      await each(cluster, event.targets, pause);
      return;
    case 'partition': {
      const addresses = await outsideAddresses(cluster, event.targets);
      await each(cluster, event.targets, (c) => cut(c, addresses));
      return;
    }
    case 'restart-db':
      // A clean shutdown. Use kill:db for a crash.
      await each(cluster, event.targets, stop);
      return;
    case 'clock-skew':
      await each(cluster, event.targets, (c) => skewClock(c, event.params ?? {}));
      return;
    case 'latency':
      for (const name of event.targets) await slowDown(cluster, name, event.params ?? {});
      return;
    case 'drop-connections':
      for (const name of event.targets) await toxiproxy(cluster, `/proxies/${name}`, { enabled: false });
      return;
    case 'disk-full':
      // Most databases stop when they cannot write. They are started again once there is space.
      await each(cluster, event.targets, async (c) => (await supervised(c)) && keepDown(c));
      await fillDisk(cluster);
      return;
    case 'failover':
      await failOver(cluster, event.targets);
      return;
  }
}

export async function undo(cluster: Cluster, event: FaultEvent): Promise<void> {
  switch (event.type) {
    case 'kill':
    case 'restart-db':
      await each(cluster, event.targets, startAndWait);
      return;
    case 'pause':
      await each(cluster, event.targets, resume);
      return;
    case 'partition':
      await each(cluster, event.targets, reconnect);
      return;
    case 'clock-skew':
      await each(cluster, event.targets, resetClock);
      return;
    case 'latency':
      for (const name of event.targets) await speedUp(cluster, name);
      return;
    case 'drop-connections':
      for (const name of event.targets) await toxiproxy(cluster, `/proxies/${name}`, { enabled: true });
      return;
    case 'disk-full':
      await freeDisk(cluster);
      await each(cluster, event.targets, startAndWait);
      return;
    case 'failover':
      await rejoin(cluster, event.targets);
      return;
  }
}

/** Undo everything on every node, whatever state it is in. Safe to repeat. */
export async function healAll(cluster: Cluster): Promise<void> {
  const has = (name: string) => cluster.nodes.some((n) => n.name === name);
  if (has(proxyService)) await clearProxy(cluster);
  if (has(diskService)) await freeDisk(cluster);
  const names = cluster.nodes
    .filter((n) => faultableRoles.includes(n.role as FaultableRole))
    .map((n) => n.name);
  await each(cluster, names, async (container) => {
    const info = await container.inspect();
    if (info.State.Running) {
      // There may be nothing to resume while the process is down.
      await exec(container, ['sh', '-c', 'kill -CONT -1']);
      if (info.Config.Env.some((e) => e.startsWith('FAKETIME_'))) await resetClock(container);
      const caps = (info.HostConfig.CapAdd ?? []) as string[];
      if (caps.some((c) => c.endsWith('NET_ADMIN'))) await reconnect(container);
    }
    await startAndWait(container);
  });
}
