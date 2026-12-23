import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join, relative } from 'node:path';
import type Docker from 'dockerode';
import { build } from 'esbuild';
import type { Adapter } from './adapters.ts';
import { repoRoot, sh } from './util.ts';

const notInImages = ['node_modules', 'dist', 'test', 'tests', '__pycache__', 'README.md'];

function* files(path: string): Generator<string> {
  if (!existsSync(path)) return;
  if (statSync(path).isFile()) {
    yield path;
    return;
  }
  for (const entry of readdirSync(path).sort()) {
    if (entry.startsWith('.') || notInImages.includes(entry)) continue;
    yield* files(join(path, entry));
  }
}

/** A tag that changes exactly when the inputs do, so a rebuild is skipped otherwise. */
function contentTag(paths: readonly string[]): string {
  const hash = createHash('sha256');
  for (const path of paths) {
    for (const file of files(join(repoRoot, path))) {
      hash
        .update(`${relative(repoRoot, file)}\0`)
        .update(readFileSync(file))
        .update('\0');
    }
  }
  return hash.digest('hex').slice(0, 12);
}

const imageExists = (docker: Docker, tag: string) =>
  docker
    .getImage(tag)
    .inspect()
    .then(() => true)
    .catch(() => false);

/**
 * Behind a TLS-inspecting proxy, set HTTPS_PROXY and point FAULTLINE_BUILD_CA at
 * the CA bundle. The CA is a build secret and never ends up in an image.
 */
function proxyArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy;
  const ca = env.FAULTLINE_BUILD_CA;
  return [
    ...(proxy
      ? ['--network', 'host', '--build-arg', `HTTPS_PROXY=${proxy}`, '--build-arg', `https_proxy=${proxy}`]
      : []),
    ...(ca ? ['--secret', `id=ca,src=${ca}`] : []),
  ];
}

const dockerBuild = (tag: string, dockerfile: string, context: string, args: readonly string[] = []) =>
  sh('docker', ['build', '-q', '-t', tag, '-f', dockerfile, ...args, context]);

async function nodeBase(docker: Docker): Promise<string> {
  const tag = `faultline/node-base:${contentTag(['docker/node-base.Dockerfile', 'docker/setup.sh'])}`;
  if (!(await imageExists(docker, tag))) {
    await dockerBuild(tag, 'docker/node-base.Dockerfile', 'docker', proxyArgs());
  }
  return tag;
}

/** Bundle the adapter's own code. Everything from npm stays outside the bundle, unmodified. */
async function bundle(adapter: Adapter, outdir: string): Promise<void> {
  const src = join(adapter.dir, 'src');
  await build({
    entryPoints: [
      ...readdirSync(src)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => ({ in: join(src, f), out: basename(f, '.ts') })),
      // Runs in a container of its own, next to clusters that run agents.
      { in: join(repoRoot, 'adapters/kit/src/mocks-main.ts'), out: 'mocks' },
    ],
    outdir,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'external',
    alias: {
      '@faultline/adapter-kit': join(repoRoot, 'adapters/kit/src/index.ts'),
      '@faultline/protocol': join(repoRoot, 'packages/protocol/src/index.ts'),
    },
    sourcemap: 'inline',
    logLevel: 'error',
  });
}

const building = new Map<string, Promise<string>>();

/** Build the adapter's image if its inputs changed. Returns the tag. Parallel runs share one build. */
export function ensureImage(docker: Docker, adapter: Adapter): Promise<string> {
  let image = building.get(adapter.system);
  if (!image) {
    image = buildImage(docker, adapter);
    building.set(adapter.system, image);
  }
  return image;
}

async function buildImage(docker: Docker, adapter: Adapter): Promise<string> {
  const dir = relative(repoRoot, adapter.dir);
  const hash = contentTag([
    dir,
    'adapters/kit',
    'packages/protocol/src',
    'packages/protocol/package.json',
    'docker',
    'packages/controller/src/images.ts',
  ]);
  const tag = `faultline/${adapter.system}:${hash}`;
  if (await imageExists(docker, tag)) return tag;

  if (adapter.runtime === 'python') {
    await dockerBuild(tag, `${dir}/Dockerfile`, '.', proxyArgs());
    return tag;
  }
  const base = adapter.base ?? (await nodeBase(docker));
  mkdirSync(join(repoRoot, '.build'), { recursive: true });
  const context = mkdtempSync(join(repoRoot, '.build', `${adapter.system}-`));
  try {
    const { name } = JSON.parse(readFileSync(join(adapter.dir, 'package.json'), 'utf8')) as { name: string };
    await sh('pnpm', [
      `--filter=${name}`,
      'deploy',
      '--legacy',
      '--prod',
      '--config.node-linker=hoisted',
      context,
    ]);
    await bundle(adapter, join(context, 'dist'));
    cpSync(join(adapter.dir, 'package.json'), join(context, 'package.json'));
    await dockerBuild(tag, 'docker/node-adapter.Dockerfile', context, ['--build-arg', `BASE=${base}`]);
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
  return tag;
}
