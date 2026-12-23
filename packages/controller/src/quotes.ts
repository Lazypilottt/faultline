import type { Guarantees } from '@faultline/checkers';

/** Reduce Markdown to the words a reader sees, so a quote matches whatever its formatting. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/:(?:ref|doc|setting|class|meth|func|attr|term):`([^`<]*?)(?:\s*<[^>]*>)?`/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
    .replace(/&nbsp;|&#x20;/g, ' ')
    .replace(/(^|\W)_+|_+(?=\W|$)/g, '$1')
    .replace(/[*`~|>\\]/g, '')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface QuoteCheck {
  url: string;
  quote: string;
  problem?: string;
}

/** Fetch each quote's source at its fixed commit and look for the quote in it. */
export async function checkQuotes(
  g: Guarantees,
  fetchText: (url: string) => Promise<string>,
): Promise<QuoteCheck[]> {
  const sources = new Map<string, Promise<string>>();
  const load = (url: string) => {
    let text = sources.get(url);
    if (!text) {
      const raw = url
        .replace('https://github.com/', 'https://raw.githubusercontent.com/')
        .replace('/blob/', '/');
      text = fetchText(raw.replace(/#.*$/, '')).then(plainText);
      sources.set(url, text);
    }
    return text;
  };
  return Promise.all(
    [...g.claims, ...g.allowances, ...g.recommendations, ...g.ambiguities].map(
      async ({ url, quote, source }) => {
        if (!source) return { url, quote, problem: 'no source to check against' };
        try {
          const found = (await load(source)).includes(plainText(quote));
          return { url, quote, ...(found ? {} : { problem: `not found in ${source}` }) };
        } catch (error) {
          return { url, quote, problem: error instanceof Error ? error.message : String(error) };
        }
      },
    ),
  );
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.text();
}
