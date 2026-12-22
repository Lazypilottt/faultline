import { faultableRoles, type FaultableRole, type FaultEvent } from '@faultline/protocol';
import type Docker from 'dockerode';
import type { Cluster } from '../cluster.ts';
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

/** Kill every process in the container except its init, which then exits by itself. */
async function kill(container: Docker.Container): Promise<void> {
  await exec(container, ['sh', '-c', 'kill -KILL -1']).catch(() => undefined);
  await until('the container to die', 2000, async () => !(await isRunning(container)), undefined, 50).catch(
    () => container.kill({ signal: 'SIGKILL' }),
  );
  await until('the container to die', 5000, async () => !(await isRunning(container)), undefined, 50);
}

async function startAndWait(container: Docker.Container): Promise<void> {
  if (!(await isRunning(container))) await container.start();
  await until('the container to be healthy', 90_000, async () => {
    const { State } = await container.inspect();
    return State.Running && (!State.Health || State.Health.Status === 'healthy');
  });
}

const pause = (container: Docker.Container) => mustExec(container, 'kill -STOP -1');
const resume = (container: Docker.Container) => mustExec(container, 'kill -CONT -1');

/** Addresses on the system network of every node outside `inside`. The witness is never on it. */
async function outsideAddresses(cluster: Cluster, inside: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of await cluster.docker.listContainers({ filters: byRun(cluster.runId) })) {
    if (inside.includes(c.Labels[serviceLabel]!) || c.Labels[roleLabel] === 'witness') continue;
    const address = c.NetworkSettings.Networks[`${cluster.runId}_system`]?.IPAddress;
    if (address) out.push(address);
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
      await each(cluster, event.targets, (c) => c.stop({ t: 10 }));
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
  }
}

/** Undo everything on every node, whatever state it is in. Safe to repeat. */
export async function healAll(cluster: Cluster): Promise<void> {
  const names = cluster.nodes
    .filter((n) => faultableRoles.includes(n.role as FaultableRole))
    .map((n) => n.name);
  await each(cluster, names, async (container) => {
    const info = await container.inspect();
    if (info.State.Running) {
      await resume(container);
      const caps = (info.HostConfig.CapAdd ?? []) as string[];
      if (caps.some((c) => c.endsWith('NET_ADMIN'))) await reconnect(container);
    }
    await startAndWait(container);
  });
}
