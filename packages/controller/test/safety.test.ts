import { describe, expect, test } from 'vitest';
import { clusterProblems, type ComposeConfig } from '../src/cluster.ts';
import { assertLocalEndpoint, currentEndpoint, sweep } from '../src/docker.ts';
import { repoRoot } from '../src/util.ts';

describe('remote Docker daemons', () => {
  test('local sockets are fine', () => {
    for (const e of ['unix:///var/run/docker.sock', 'npipe:////./pipe/docker_engine']) {
      expect(() => assertLocalEndpoint(e, {})).not.toThrow();
    }
  });

  test.each(['tcp://10.0.0.5:2376', 'ssh://me@prod', 'tcp://127.0.0.1:2375'])('%s is refused', (endpoint) => {
    expect(() => assertLocalEndpoint(endpoint, {})).toThrow('not a local socket');
    expect(() => assertLocalEndpoint(endpoint, { FAULTLINE_ALLOW_REMOTE_DOCKER: 'yes' })).toThrow();
    expect(() => assertLocalEndpoint(endpoint, { FAULTLINE_ALLOW_REMOTE_DOCKER: '1' })).not.toThrow();
  });

  test('DOCKER_HOST wins over the context', async () => {
    expect(await currentEndpoint({ DOCKER_HOST: 'ssh://me@prod' })).toBe('ssh://me@prod');
  });
});

test('cleaning up an empty run ID is an error, not a cleanup of every run', async () => {
  const docker = {} as Parameters<typeof sweep>[0];
  await expect(sweep(docker, '')).rejects.toThrow('empty');
});

describe('clusterProblems', () => {
  const good = (): ComposeConfig => {
    const labels = (role: string) => ({ 'faultline.run': 'r1', 'faultline.role': role });
    return {
      services: {
        witness: {
          labels: labels('witness'),
          networks: { witness: null },
          ports: [{ host_ip: '127.0.0.1' }],
          volumes: [
            { type: 'bind', source: `${repoRoot}/clusters/witness.sql`, target: '/x', read_only: true },
          ],
        },
        db: { labels: labels('db'), networks: { system: null } },
        worker: {
          labels: labels('worker'),
          networks: { system: null, witness: null },
          cap_add: ['NET_ADMIN'],
          volumes: [{ type: 'bind', source: '/runs/r1/events', target: '/events' }],
        },
      },
      networks: { system: { labels: { 'faultline.run': 'r1' } } },
    };
  };
  const check = (c: ComposeConfig) => clusterProblems(c, 'r1', '/runs/r1');

  test('accepts a well-formed cluster', () => expect(check(good())).toEqual([]));

  const bad: [string, (c: ComposeConfig) => void][] = [
    ['missing label', (c) => (c.services.db!.labels = {})],
    ["another run's label", (c) => (c.services.db!.labels!['faultline.run'] = 'r2')],
    ['unknown role', (c) => (c.services.db!.labels!['faultline.role'] = 'boss')],
    ['privileged', (c) => (c.services.worker!.privileged = true)],
    ['host PID namespace', (c) => (c.services.worker!.pid = 'host')],
    ['host network', (c) => (c.services.worker!.network_mode = 'host')],
    ['extra capability', (c) => c.services.worker!.cap_add!.push('SYS_TIME')],
    ['host device', (c) => (c.services.worker!.devices = ['/dev/sda'])],
    ['Docker socket', (c) => c.services.worker!.volumes!.push(bind('/var/run/docker.sock'))],
    ['path that only looks inside the run', (c) => c.services.worker!.volumes!.push(bind('/runs/r1-other'))],
    ['writable bind of the repo', (c) => c.services.worker!.volumes!.push(bind(repoRoot))],
    ['public port', (c) => (c.services.worker!.ports = [{ host_ip: '0.0.0.0' }])],
    [
      'witness on the system network',
      (c) => (c.services.witness!.networks = { system: null, witness: null }),
    ],
    ['database on the witness network', (c) => (c.services.db!.networks = { system: null, witness: null })],
    ['no witness', (c) => delete c.services.witness],
    ['external network', (c) => (c.networks!.system!.external = true)],
    ['unlabelled network', (c) => (c.networks!.extra = {})],
  ];
  const bind = (source: string) => ({ type: 'bind', source, target: '/mnt' });

  test.each(bad)('rejects: %s', (_, breakIt) => {
    const config = good();
    breakIt(config);
    expect(check(config).length).toBeGreaterThan(0);
  });
});
