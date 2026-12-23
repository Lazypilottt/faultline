import { createWriteStream, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FaultType, WorkloadKind } from '@faultline/protocol';
import type Docker from 'dockerode';
import type { Adapter } from './adapters.ts';
import { byRun, demux, imageCommand, roleLabel, runLabel, serviceLabel, sweep } from './docker.ts';
import { frontServices, overlaysFor, proxyService, supervisorOverlay } from './overlays.ts';
import { errorText, repoRoot, sh } from './util.ts';

export const roles = ['worker', 'server', 'db', 'control', 'witness', 'helper'] as const;
export type Role = (typeof roles)[number];

export interface Node {
  name: string;
  role: Role;
  /** Workers reach this node through the proxy, so its connections can be slowed down or cut. */
  proxied?: boolean;
}

interface ComposeService {
  image?: string;
  command?: string[] | null;
  entrypoint?: string[] | null;
  labels?: Record<string, string>;
  networks?: Record<string, unknown>;
  network_mode?: string;
  pid?: string;
  ipc?: string;
  privileged?: boolean;
  devices?: unknown[];
  cap_add?: string[];
  volumes?: { type: string; source?: string; target: string; read_only?: boolean }[];
  ports?: { host_ip?: string }[];
}

export interface ComposeConfig {
  services: Record<string, ComposeService>;
  networks?: Record<string, { labels?: Record<string, string>; external?: boolean }>;
  volumes?: Record<string, { labels?: Record<string, string>; external?: boolean } | null>;
}

/**
 * Refuse any cluster definition that could let a fault or a container reach the
 * host, the witness, or another run. Returns every problem found.
 */
export function clusterProblems(config: ComposeConfig, runId: string, runDir: string): string[] {
  const problems: string[] = [];
  for (const [name, s] of Object.entries(config.services)) {
    const role = s.labels?.[roleLabel];
    if (s.labels?.[runLabel] !== runId) problems.push(`${name}: missing label ${runLabel}=${runId}`);
    if (!role || !(roles as readonly string[]).includes(role))
      problems.push(`${name}: unknown role "${role}"`);
    if (s.privileged) problems.push(`${name}: must not be privileged`);
    if (s.pid) problems.push(`${name}: must not share a PID namespace`);
    if (s.ipc === 'host') problems.push(`${name}: must not share the host IPC namespace`);
    if (s.network_mode) problems.push(`${name}: must not set network_mode`);
    if (s.devices?.length) problems.push(`${name}: must not use host devices`);
    for (const cap of s.cap_add ?? []) {
      if (cap !== 'NET_ADMIN') problems.push(`${name}: capability ${cap} is not allowed`);
    }
    for (const v of s.volumes ?? []) {
      if (v.type !== 'bind') continue;
      const source = resolve(v.source ?? '');
      const inside = (dir: string) => source === dir || source.startsWith(`${dir}/`);
      if (!inside(resolve(runDir)) && !(v.read_only && inside(repoRoot))) {
        problems.push(`${name}: bind mount of ${source} is not allowed`);
      }
    }
    for (const p of s.ports ?? []) {
      if (p.host_ip !== '127.0.0.1') problems.push(`${name}: ports must be published on 127.0.0.1 only`);
    }
    const networks = Object.keys(s.networks ?? {});
    if (role === 'witness' && networks.join() !== 'witness') {
      problems.push(`${name}: the witness must be on the witness network only`);
    }
    if ((role === 'db' || role === 'server') && networks.includes('witness')) {
      problems.push(`${name}: the system under test must not reach the witness network`);
    }
  }
  if (Object.values(config.services).filter((s) => s.labels?.[roleLabel] === 'witness').length !== 1) {
    problems.push('there must be exactly one witness');
  }
  for (const kind of ['networks', 'volumes'] as const) {
    for (const [name, item] of Object.entries(config[kind] ?? {})) {
      if (item?.external) problems.push(`${kind} ${name}: must not be external`);
      if (item?.labels?.[runLabel] !== runId) problems.push(`${kind} ${name}: missing label ${runLabel}`);
    }
  }
  return problems;
}

export interface ClusterOptions {
  docker: Docker;
  adapter: Adapter;
  runId: string;
  runDir: string;
  image: string;
  /** Names of topology overlays from the adapter's manifest. */
  topologies?: readonly string[];
  /** Some faults need extra parts in the cluster, such as a proxy or a small disk. */
  faultTypes?: ReadonlySet<FaultType>;
  workload?: WorkloadKind;
  env?: Record<string, string>;
}

export class Cluster {
  readonly #o: ClusterOptions;
  #files: string[];
  nodes: Node[] = [];

  constructor(options: ClusterOptions) {
    this.#o = options;
    const overlays = (options.topologies ?? []).map((name) => {
      const file = options.adapter.topologies[name];
      if (!file) {
        const known = Object.keys(options.adapter.topologies).join(', ') || 'none';
        throw new Error(`${options.adapter.system} has no "${name}" topology. Available: ${known}`);
      }
      return file;
    });
    this.#files = [
      join(repoRoot, 'clusters/common.yaml'),
      ...[options.adapter.compose, ...overlays].map((f) => resolve(options.adapter.dir, f)),
    ];
  }

  get docker(): Docker {
    return this.#o.docker;
  }

  get runId(): string {
    return this.#o.runId;
  }

  #compose(args: string[], timeoutMs?: number): Promise<string> {
    return sh(
      'docker',
      [
        'compose',
        ...['--project-name', this.runId],
        ...['--project-directory', join(repoRoot, 'clusters')],
        ...this.#files.flatMap((f) => ['-f', f]),
        ...args,
      ],
      {
        env: {
          ...process.env,
          ...this.#o.env,
          FAULTLINE_RUN_ID: this.runId,
          FAULTLINE_RUN_DIR: this.#o.runDir,
          FAULTLINE_IMAGE: this.#o.image,
        },
        ...(timeoutMs ? { timeoutMs } : {}),
      },
    );
  }

  /** Read the cluster definition and check it is safe. Starts nothing. */
  async plan(): Promise<Node[]> {
    const read = async () => JSON.parse(await this.#compose(['config', '--format', 'json'])) as ComposeConfig;
    let config = await read();
    const { workload = 'jobs', faultTypes = new Set(), runDir } = this.#o;
    const overlays = overlaysFor(workload, faultTypes, config, this.runId, runDir);
    const fronts = new Set(frontServices(config).map((f) => f.name));
    const add = async (files: readonly string[]) => {
      if (files.length === 0) return;
      this.#files = [...this.#files, ...files];
      config = await read();
    };
    await add(overlays);
    await add(
      await supervisorOverlay(faultTypes, config, runDir, (image) => imageCommand(this.docker, image)),
    );
    const hasProxy = proxyService in config.services;
    const problems = clusterProblems(config, this.runId, this.#o.runDir);
    if (problems.length > 0) throw new Error(`unsafe cluster definition:\n  ${problems.join('\n  ')}`);
    this.nodes = Object.entries(config.services)
      .map(([name, s]) => ({
        name,
        role: s.labels![roleLabel] as Role,
        ...(hasProxy && fronts.has(name) && { proxied: true }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    return this.nodes;
  }

  async up(): Promise<void> {
    await this.#compose(['up', '--detach', '--wait', '--wait-timeout', '180'], 240_000);
  }

  /** The container of a node, found by this run's label and never by name alone. */
  async container(name: string): Promise<Docker.Container> {
    const found = await this.docker.listContainers({
      all: true,
      filters: { label: [`${runLabel}=${this.runId}`, `${serviceLabel}=${name}`] },
    });
    if (found.length !== 1) throw new Error(`expected one container for ${name}, found ${found.length}`);
    return this.docker.getContainer(found[0]!.Id);
  }

  async hostPort(name: string, port: number): Promise<number> {
    const info = await (await this.container(name)).inspect();
    const binding = info.NetworkSettings.Ports[`${port}/tcp`]?.[0];
    if (!binding) throw new Error(`${name} does not publish port ${port}`);
    return Number(binding.HostPort);
  }

  async images(): Promise<Record<string, { image: string; id: string; digests: string[] }>> {
    const out: Record<string, { image: string; id: string; digests: string[] }> = {};
    for (const c of await this.docker.listContainers({ all: true, filters: byRun(this.runId) })) {
      // An image can be gone while its container still runs, if someone built the same tag again.
      const image = await this.docker
        .getImage(c.ImageID)
        .inspect()
        .catch(() => undefined);
      out[c.Labels[serviceLabel] ?? c.Id] = {
        image: c.Image,
        id: c.ImageID,
        digests: image?.RepoDigests ?? [],
      };
    }
    return out;
  }

  async saveLogs(dir: string): Promise<void> {
    mkdirSync(dir, { recursive: true });
    const containers = await this.docker.listContainers({ all: true, filters: byRun(this.runId) });
    await Promise.all(
      containers.map(async (c) => {
        const file = join(dir, `${c.Labels[serviceLabel] ?? c.Id}.log`);
        try {
          const container = this.docker.getContainer(c.Id);
          // `follow` makes dockerode stream. Every container has been stopped by now, so it ends.
          const raw = await container.logs({ stdout: true, stderr: true, timestamps: true, follow: true });
          const text = new PassThrough();
          demux(container, raw, text);
          raw.on('end', () => text.end());
          await pipeline(text, createWriteStream(file));
        } catch (error) {
          console.error(`could not save logs of ${c.Names[0]}: ${errorText(error)}`);
        }
      }),
    );
  }

  /** Stop the cluster, save its logs, and remove every trace of it. Safe to call at any point. */
  async down(logDir?: string): Promise<void> {
    try {
      const running = await this.docker.listContainers({ filters: byRun(this.runId) });
      await Promise.all(
        running.map((c) =>
          this.docker
            .getContainer(c.Id)
            .kill()
            .catch(() => undefined),
        ),
      );
      if (logDir) await this.saveLogs(logDir);
      await this.#compose(['down', '--volumes', '--remove-orphans', '--timeout', '1'], 60_000);
    } catch (error) {
      console.error(`compose down failed, removing by label: ${errorText(error)}`);
    }
    await sweep(this.docker, this.runId);
  }
}
