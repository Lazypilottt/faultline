import { createServer, type Server } from 'node:http';
import { sleep, type EffectInput } from '@faultline/adapter-kit';

export interface RecorderLedger {
  effect<T>(input: EffectInput, body: () => Promise<T>): Promise<T>;
  observe(kind: string, id: string | null, data?: Record<string, unknown>): Promise<void>;
}

export interface RecorderOptions {
  /** How long every answer takes. The request counts from the moment it arrives. */
  delayMs: number;
  /** Which worker is behind an address, if that can be found out. */
  whoIs: (address: string) => Promise<string>;
}

/**
 * Stands in for the outside services that a team's workers call. A request to
 * `/<effect>/<id>`, with any method and body, is one side effect of that ID.
 * As with a real payments API, repeating an `Idempotency-Key` has no effect.
 */
export function createRecorder(ledger: RecorderLedger, { delayMs, whoIs }: RecorderOptions): Server {
  const times = new Map<string, number>();
  const byKey = new Map<string, Promise<void>>();
  return createServer((req, res) => {
    const reply = (status: number, value: object) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const path = new URL(req.url ?? '/', 'http://recorder').pathname;
    if (path === '/health') return void reply(200, { ok: true });
    const [effect, id, ...rest] = path.slice(1).split('/').map(decodeURIComponent);
    if (!effect || !id || rest.length > 0) {
      return void reply(404, { error: `expected /<effect>/<id>, not ${path}` });
    }
    const full = `${id}/${effect}`;
    const make = async () => {
      const attempt = (times.get(full) ?? 0) + 1;
      times.set(full, attempt);
      const worker = await whoIs(req.socket.remoteAddress ?? '');
      await ledger.effect({ id: full, kind: 'request', attempt, payload: path, worker }, () =>
        sleep(delayMs),
      );
    };
    const handle = async () => {
      const header = req.headers['idempotency-key'];
      const key = header === undefined ? undefined : `${effect} ${String(header)}`;
      const known = key === undefined ? undefined : byKey.get(key);
      const made = known ?? make();
      if (key !== undefined && !known) {
        byKey.set(key, made);
        made.catch(() => byKey.delete(key));
      }
      await made;
      if (known) await ledger.observe('request-replayed', full, { idempotencyKey: header });
      reply(200, { ok: true });
    };
    req.resume();
    handle().catch((error: unknown) => {
      console.error(`${path} failed:`, error);
      reply(500, { error: 'the request could not be recorded' });
    });
  });
}
