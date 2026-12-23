import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FaultType, WorkloadKind } from '@faultline/protocol';
import { Document, type YAMLSeq } from 'yaml';
import type { ComposeConfig } from './cluster.ts';
import { roleLabel, runLabel } from './docker.ts';

export const portLabel = 'faultline.port';
export const dataLabel = 'faultline.data';

export const proxyService = 'toxiproxy';
export const diskService = 'disk';
export const standbyService = 'db-2';
export const mocksService = 'mocks';
export const clockFile = '/tmp/faultline-clock';
const superviseScript = '/faultline/supervise.sh';
/** While this exists, the supervisor leaves the process down. */
export const downFile = '/tmp/faultline-down';
export const pidFile = '/tmp/faultline-pid';
export const fillFile = '/data/.faultline-fill';
const diskSizeMb = 512;

type Service = ComposeConfig['services'][string];

/** The services that workers talk to: the server if there is one, and otherwise the database. */
export function frontServices(config: ComposeConfig): { name: string; port: number }[] {
  const withPort = Object.entries(config.services).flatMap(([name, s]) => {
    const port = Number(s.labels?.[portLabel]);
    return port ? [{ name, port, role: s.labels![roleLabel] }] : [];
  });
  const servers = withPort.filter((s) => s.role === 'server');
  return servers.length > 0 ? servers : withPort.filter((s) => s.role === 'db');
}

const byRole = (config: ComposeConfig, ...roles: string[]) =>
  Object.entries(config.services)
    .filter(([, s]) => roles.includes(s.labels?.[roleLabel] ?? ''))
    .map(([name]) => name);

const isPostgres = (s: Service | undefined) => /(^|\/)postgres:/.test(s?.image ?? '');

/** `libfaketime` reads its offset from a file, so the nemesis can change it at any time. */
const clock = (config: ComposeConfig) => ({
  services: Object.fromEntries(
    byRole(config, 'worker').map((name) => [
      name,
      {
        environment: {
          LD_PRELOAD: '/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1',
          FAKETIME_TIMESTAMP_FILE: clockFile,
          FAKETIME_CACHE_DURATION: '1',
          FAKETIME_DONT_FAKE_MONOTONIC: '1',
        },
      },
    ]),
  ),
});

/**
 * Clients move to a network of their own. There the proxy answers under the name
 * of the service it stands in for, so nothing in the adapter has to change.
 */
function proxy(
  config: ComposeConfig,
  runId: string,
  runDir: string,
  fronts: { name: string; port: number }[],
  clients: string[],
) {
  if (new Set(fronts.map((f) => f.port)).size < fronts.length) {
    throw new Error('two proxied services use the same port');
  }
  const proxies = fronts.map(({ name, port }) => ({
    name,
    listen: `0.0.0.0:${port}`,
    // By container name, because on this network the service name is the proxy itself.
    upstream: `${runId}-${name}-1:${port}`,
    enabled: true,
  }));
  writeFileSync(join(runDir, 'toxiproxy.json'), JSON.stringify(proxies));
  const labels = { [runLabel]: runId };
  return {
    networks: { edge: { labels } },
    services: {
      [proxyService]: {
        image: 'shopify/toxiproxy:2.1.4',
        command: ['-host=0.0.0.0', '-config=/toxiproxy.json'],
        labels: { ...labels, [roleLabel]: 'helper' },
        networks: { edge: { aliases: fronts.map((f) => f.name) }, system: {} },
        ports: ['127.0.0.1::8474'],
        volumes: [`${join(runDir, 'toxiproxy.json')}:/toxiproxy.json:ro`],
        healthcheck: {
          test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8474/version'],
          interval: '30s',
          start_period: '3m',
          start_interval: '1s',
          timeout: '3s',
          retries: 60,
        },
        depends_on: Object.fromEntries(fronts.map((f) => [f.name, { condition: 'service_healthy' }])),
      },
      ...Object.fromEntries(
        clients.map((name) => [
          name,
          {
            networks: ['edge', 'witness'],
            depends_on: { [proxyService]: { condition: 'service_healthy' } },
          },
        ]),
      ),
    },
  };
}

/** Data lives on a small in-memory disk. A helper keeps it mounted while the database is down. */
function disk(config: ComposeConfig, runId: string) {
  const found = Object.entries(config.services).filter(([, s]) => s.labels?.[dataLabel]);
  const [name, service] = found[0] ?? [];
  if (!name || !service || found.length > 1) throw new Error('disk-full needs exactly one database');
  const labels = { [runLabel]: runId };
  return {
    volumes: {
      disk: {
        labels,
        driver_opts: { type: 'tmpfs', device: 'tmpfs', o: `size=${diskSizeMb}m` },
      },
    },
    services: {
      [diskService]: {
        image: 'alpine:3.20',
        init: true,
        command: ['sleep', 'infinity'],
        labels: { ...labels, [roleLabel]: 'helper' },
        networks: ['system'],
        volumes: ['disk:/data'],
      },
      [name]: {
        volumes: [`disk:${service.labels![dataLabel]}`],
        depends_on: { [diskService]: { condition: 'service_started' } },
      },
    },
  };
}

/** A second PostgreSQL node with synchronous replication. Clients reach the primary through the proxy. */
function postgresPair(config: ComposeConfig, runId: string, primary: string) {
  const service = config.services[primary]!;
  const node = (peer: string, wait: boolean) => ({
    entrypoint: ['/faultline/postgres-ha.sh'],
    command: service.command,
    environment: { PEER: peer, ...(wait && { WAIT_FOR_PEER: 'yes' }) },
    volumes: [
      './postgres-ha.sh:/faultline/postgres-ha.sh:ro',
      './postgres-ha-init.sh:/docker-entrypoint-initdb.d/postgres-ha-init.sh:ro',
    ],
  });
  return {
    services: {
      [primary]: node(standbyService, false),
      [standbyService]: {
        extends: { file: 'templates.yaml', service: 'postgres' },
        ...node(primary, true),
        labels: { [runLabel]: runId, [roleLabel]: 'db' },
        depends_on: { [primary]: { condition: 'service_healthy' } },
      },
    },
  };
}

type Overlay = { services: Record<string, object> };

/** Compose merges lists. For a service that already exists, a new list of networks replaces the old one. */
function toYaml(overlay: Overlay, config: ComposeConfig): string {
  const doc = new Document(overlay);
  for (const [name, service] of Object.entries(overlay.services)) {
    if (name in config.services && 'networks' in service && Array.isArray(service.networks)) {
      (doc.getIn(['services', name, 'networks']) as YAMLSeq).tag = '!override';
    }
  }
  return String(doc);
}

/** Faults that take a server or database down and bring it back. */
const takesDown: readonly FaultType[] = ['kill', 'restart-db', 'disk-full', 'failover'];

export const isSupervised = (command: readonly string[] | null | undefined) =>
  command?.[0] === superviseScript;

/** Needs the final definition of the cluster, because it wraps whatever each container runs. */
export async function supervisorOverlay(
  types: ReadonlySet<FaultType>,
  config: ComposeConfig,
  runDir: string,
  imageCommand: (image: string) => Promise<{ entrypoint: string[]; command: string[] }>,
): Promise<string[]> {
  const names = takesDown.some((t) => types.has(t)) ? byRole(config, 'db', 'server') : [];
  if (names.length === 0) return [];
  const services: Record<string, object> = {};
  for (const name of names) {
    const { image = '', entrypoint, command } = config.services[name]!;
    const builtIn = await imageCommand(image);
    // Compose replaces `$` in what it reads. Its own output has that escaped already, an image's command has not.
    const escaped = (words: readonly string[]) => words.map((word) => word.replaceAll('$', '$$$$'));
    services[name] = {
      init: false,
      entrypoint: [superviseScript],
      command: [
        ...(entrypoint ?? escaped(builtIn.entrypoint)),
        // As in Docker, an entrypoint of its own makes the image's command void.
        ...(command ?? (entrypoint ? [] : escaped(builtIn.command))),
      ],
      volumes: [`./supervise.sh:${superviseScript}:ro`],
    };
  }
  const file = join(runDir, 'compose-supervisor.yaml');
  writeFileSync(file, toYaml({ services }, config));
  return [file];
}

/** The outside world, for workers that run agents. */
const mocks = (config: ComposeConfig) => ({
  services: {
    [mocksService]: { extends: { file: 'templates.yaml', service: 'mocks' } },
    ...Object.fromEntries(
      byRole(config, 'worker').map((name) => [
        name,
        { depends_on: { [mocksService]: { condition: 'service_healthy' } } },
      ]),
    ),
  },
});

/** What a run needs on top of the adapter's own cluster, because of its faults or its workload. */
export function overlaysFor(
  workload: WorkloadKind,
  types: ReadonlySet<FaultType>,
  config: ComposeConfig,
  runId: string,
  runDir: string,
): string[] {
  const overlays: Record<string, Overlay> = {};
  if (workload === 'agents') overlays.mocks = mocks(config);
  const slow = types.has('latency') || types.has('drop-connections');
  if (types.has('clock-skew')) overlays.clock = clock(config);
  if (types.has('disk-full')) overlays.disk = disk(config, runId);
  if (types.has('failover')) {
    if (types.has('disk-full')) throw new Error('failover and disk-full cannot be used in one run');
    const [primary, ...more] = byRole(config, 'db').filter((n) => isPostgres(config.services[n]));
    if (!primary || more.length > 0) throw new Error('failover needs a system with one PostgreSQL database');
    if (byRole(config, 'server').length > 0)
      throw new Error('failover does not support systems with a server yet');
    overlays.failover = postgresPair(config, runId, primary);
    const port = Number(config.services[primary]!.labels![portLabel]);
    overlays.proxy = proxy(
      config,
      runId,
      runDir,
      [{ name: primary, port }],
      byRole(config, 'worker', 'control'),
    );
  } else if (slow) {
    const fronts = frontServices(config);
    if (fronts.length === 0) throw new Error('no service has a port that could be put behind a proxy');
    overlays.proxy = proxy(config, runId, runDir, fronts, byRole(config, 'worker'));
  }
  return Object.entries(overlays).map(([name, content]) => {
    const file = join(runDir, `compose-${name}.yaml`);
    writeFileSync(file, toYaml(content, config));
    return file;
  });
}
