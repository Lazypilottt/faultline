import { PassThrough } from 'node:stream';
import Docker from 'dockerode';
import type Modem from 'docker-modem';
import { sh } from './util.ts';

export const runLabel = 'faultline.run';
export const roleLabel = 'faultline.role';
export const serviceLabel = 'com.docker.compose.service';

export const allowRemoteVariable = 'FAULTLINE_ALLOW_REMOTE_DOCKER';

export const isLocalEndpoint = (endpoint: string) => /^(unix|npipe):\/\//.test(endpoint);

/**
 * Faultline kills processes and cuts networks, so it only talks to a local
 * daemon. A loopback TCP address is refused too: it is how tunnels to remote
 * daemons usually look.
 */
export function assertLocalEndpoint(endpoint: string, env: NodeJS.ProcessEnv = process.env): void {
  if (isLocalEndpoint(endpoint) || env[allowRemoteVariable] === '1') return;
  throw new Error(
    `Docker points at ${endpoint}, which is not a local socket. Faultline injects faults, so it refuses ` +
      `to use it. Set ${allowRemoteVariable}=1 only if that machine is yours.`,
  );
}

/** The endpoint the docker CLI would use, taking DOCKER_HOST and contexts into account. */
export async function currentEndpoint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.DOCKER_HOST) return env.DOCKER_HOST;
  const out = await sh('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { env });
  return out.trim();
}

export async function connect(): Promise<Docker> {
  const endpoint = await currentEndpoint();
  assertLocalEndpoint(endpoint);
  const docker = isLocalEndpoint(endpoint)
    ? new Docker({ socketPath: endpoint.replace(/^(unix|npipe):\/\//, '') })
    : new Docker();
  await docker.ping();
  return docker;
}

/** Merge Docker's multiplexed stdout and stderr into one plain stream. */
export function demux(container: Docker.Container, from: NodeJS.ReadableStream, to: PassThrough): void {
  (container.modem as Modem).demuxStream(from, to, to);
}

export interface ExecResult {
  code: number;
  output: string;
}

export async function exec(container: Docker.Container, cmd: string[]): Promise<ExecResult> {
  const instance = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, User: '0' });
  const stream = await instance.start({});
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  demux(container, stream, sink);
  await new Promise<void>((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', reject);
  });
  const { ExitCode } = await instance.inspect();
  return { code: ExitCode ?? -1, output: Buffer.concat(chunks).toString() };
}

/** What an image runs by default. Pulls the image if it is not here yet. */
export async function imageCommand(
  docker: Docker,
  image: string,
): Promise<{ entrypoint: string[]; command: string[] }> {
  const inspect = () => docker.getImage(image).inspect();
  const { Config } = await inspect().catch(async () => {
    await sh('docker', ['pull', '-q', image], { timeoutMs: 600_000 });
    return inspect();
  });
  const list = (value: string | string[] | null | undefined) => (value ? [value].flat() : []);
  return { entrypoint: list(Config.Entrypoint), command: list(Config.Cmd) };
}

export const byRun = (runId: string) => ({ label: [`${runLabel}=${runId}`] });

/** Remove everything carrying the label. With no run ID, everything from any run. */
export async function sweep(docker: Docker, runId?: string): Promise<string[]> {
  // An empty ID, say from an unset shell variable, must not widen this to every run.
  if (runId === '') throw new Error('the run ID is empty');
  const filters = { label: [runId === undefined ? runLabel : `${runLabel}=${runId}`] };
  const removed: string[] = [];
  // 404: already gone. 409: someone else is removing it right now.
  const ignoreMissing = (error: Error & { statusCode?: number }) => {
    if (error.statusCode !== 404 && error.statusCode !== 409) throw error;
  };
  for (const c of await docker.listContainers({ all: true, filters })) {
    await docker.getContainer(c.Id).remove({ force: true, v: true }).catch(ignoreMissing);
    removed.push(c.Names[0]?.slice(1) ?? c.Id);
  }
  for (const n of await docker.listNetworks({ filters })) {
    await docker.getNetwork(n.Id).remove().catch(ignoreMissing);
    removed.push(n.Name);
  }
  for (const v of (await docker.listVolumes({ filters })).Volumes ?? []) {
    await docker.getVolume(v.Name).remove().catch(ignoreMissing);
    removed.push(v.Name);
  }
  return removed;
}
