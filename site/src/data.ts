import type { Property } from '@faultline/checkers';
import type { RunFiles } from './timeline/model.ts';

export type CellState = 'held' | 'measured' | 'disclosure' | 'explained';

/** The same shape as `reports/<system>/summary.json`. */
export interface Summary {
  version: string;
  published: string;
  runs: number;
  minutes: number;
  results: { property: Property; checked: number; state: CellState; expected: number }[];
  histories: { id: string; seed: number; workload: string; faults: string; findings: string[] }[];
}

export interface SystemEntry {
  system: string;
  title: string;
  /** One of Faultline's own queues and not somebody's product. */
  own: boolean;
  /** The property that this positive control breaks. */
  brokenOnPurpose?: string;
  claims: { property: string; quote: string; url: string }[];
  /** Missing until the report has been approved. */
  summary?: Summary;
}

export interface SiteData {
  repository: string;
  systems: SystemEntry[];
}

async function get(path: string): Promise<Response> {
  const response = await fetch(`./data/${path}`);
  if (!response.ok) throw new Error(`${path} could not be loaded (${response.status})`);
  return response;
}

export const loadSite = async () => (await get('site.json')).json() as Promise<SiteData>;
export const loadPage = async (path: string) => (await get(path)).text();

/** Unpacks gzip, unless the server has already done so. */
export async function unpack(blob: Blob): Promise<string> {
  const [a, b] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (a !== 0x1f || b !== 0x8b) return blob.text();
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

export async function loadRunFiles(system: string, id: string): Promise<RunFiles> {
  const text = async (name: string) => unpack(await (await get(`${system}/${id}/${name}`)).blob());
  const [history, ledger, findings] = await Promise.all(
    ['history.jsonl.gz', 'ledger.jsonl.gz', 'findings.json'].map(text),
  );
  return { history: history!, ledger: ledger!, findings };
}

/** Pick a run's files out of whatever the reader dropped, for example a whole run folder. */
export async function readDropped(files: readonly File[]): Promise<RunFiles> {
  const find = async (name: string) => {
    const file = files.find((f) => f.name === name || f.name === `${name}.gz`);
    return file && unpack(file);
  };
  const [history, ledger, findings] = await Promise.all(
    ['history.jsonl', 'ledger.jsonl', 'findings.json'].map(find),
  );
  if (!history || !ledger) throw new Error('A run needs at least history.jsonl and ledger.jsonl.');
  return { history, ledger, findings };
}
