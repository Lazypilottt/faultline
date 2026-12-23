import { installedVersion, Rejected, serveControl, sleep } from '@faultline/adapter-kit';
import type { FinalState } from '@faultline/protocol';

const ingress = process.env.RESTATE_INGRESS!;
const admin = process.env.RESTATE_ADMIN!;

async function post(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.ok) return JSON.parse(text);
  const message = `${response.status} from ${new URL(url).pathname}: ${text.slice(0, 300)}`;
  throw response.status >= 400 && response.status < 500 ? new Rejected(message) : new Error(message);
}

interface Invocation {
  target_service_key: string;
  status: string;
  completion_result: string | null;
}

const toFinal = (i: Invocation): FinalState => {
  if (i.status !== 'completed') return 'pending';
  return i.completion_result === 'success' ? 'completed' : 'failed';
};

let serverVersion = 'unknown';

serveControl({
  describe: () => ({
    system: 'restate',
    version: serverVersion,
    workloads: ['workflows', 'agents'],
    options: [],
    config: {
      sdk: installedVersion('@restatedev/restate-sdk'),
      nodes: 1,
      retryPolicy: 'default',
      loadBalancer: 'HAProxy 3.2, by request',
    },
  }),
  async setup() {
    // Registration calls the service, so it works once the balancer sees a worker.
    for (let i = 0; ; i++) {
      try {
        await post(`${admin}/deployments`, { uri: 'http://balancer:9080' });
        break;
      } catch (error) {
        if (i === 40) throw error;
        await sleep(500);
      }
    }
    const { version } = (await (await fetch(`${admin}/version`)).json()) as { version: string };
    serverVersion = version;
  },
  async startWorkflow(workflow) {
    const url = `${ingress}/restate/send/steps/${encodeURIComponent(workflow.id)}/run`;
    const { invocationId, status } = (await post(url, workflow)) as { invocationId: string; status: string };
    return { deduplicated: status === 'PreviouslyAccepted', systemId: invocationId };
  },
  async finalStates(items) {
    const ids = items.map((i) => `'${i.id.replaceAll("'", "''")}'`).join(', ');
    const { rows } = (await post(`${admin}/query`, {
      query:
        'select target_service_key, status, completion_result from sys_invocation ' +
        `where target_service_name = 'steps' and target_service_key in (${ids})`,
    })) as { rows: Invocation[] };
    const states = new Map(rows.map((r) => [r.target_service_key, toFinal(r)]));
    return new Map(items.map((i) => [i.id, states.get(i.id) ?? 'missing']));
  },
  teardown: () => Promise.resolve(),
});
