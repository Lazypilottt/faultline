import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { marked } from 'marked';
import { parse } from 'yaml';
import type { Plugin } from 'vite';
import type { SiteData, Summary, SystemEntry } from './src/data.ts';

const root = join(import.meta.dirname, '..');
const yaml = (path: string) => parse(readFileSync(path, 'utf8')) as unknown;

/** Markdown from this repository. Links that point into it go to its files, given a base URL for them. */
function html(path: string, base: string): string {
  const text = readFileSync(path, 'utf8').replace(/^# .*\n/, '');
  const page = marked.parse(text, { async: false, gfm: true });
  return page.replace(/href="(?!https?:|#)(?:\.\.\/)*([^"]*)"/g, (_, target) => `href="${base}/${target}"`);
}

/** Everything the site shows, by path. Only what is in `reports/` can ever get here. */
export function collect(reports: string, repository: string): Map<string, string | Buffer> {
  const files = new Map<string, string | Buffer>();
  const systems: SystemEntry[] = [];
  for (const parent of ['adapters', 'controls']) {
    for (const name of readdirSync(join(root, parent)).sort()) {
      const manifest = join(root, parent, name, 'adapter.yaml');
      if (name.startsWith('_') || !existsSync(manifest)) continue;
      const adapter = yaml(manifest) as { system: string; title: string; control?: { caughtBy: string } };
      const registry = join(root, 'guarantees', `${adapter.control ? 'controls' : adapter.system}.yaml`);
      const { claims } = yaml(registry) as { claims: { property: string; quote: string; url: string }[] };
      const entry: SystemEntry = {
        system: adapter.system,
        title: adapter.title,
        // Queues that belong to Faultline itself: two broken ones and one that works.
        own: adapter.control !== undefined || adapter.system === 'echo',
        ...(adapter.control && { brokenOnPurpose: adapter.control.caughtBy }),
        claims: claims.map(({ property, quote, url }) => ({ property, quote, url })),
      };
      const dir = join(reports, adapter.system);
      if (existsSync(join(dir, 'summary.json'))) {
        const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Summary;
        entry.summary = summary;
        files.set(
          `data/${adapter.system}/report.html`,
          html(join(dir, 'report.md'), `${repository}/blob/main`),
        );
        for (const { id } of summary.histories) {
          for (const file of readdirSync(join(dir, 'runs', id))) {
            files.set(`data/${adapter.system}/${id}/${file}`, readFileSync(join(dir, 'runs', id, file)));
          }
        }
      }
      systems.push(entry);
    }
  }
  const data: SiteData = { repository, systems };
  files.set('data/site.json', JSON.stringify(data));
  files.set('data/methodology.html', html(join(root, 'docs/methodology.md'), `${repository}/blob/main`));
  return files;
}

export function siteData(reports: string, repository: string): Plugin {
  return {
    name: 'faultline-data',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = decodeURIComponent((req.url ?? '').split('?')[0]!).replace(server.config.base, '');
        const file = path.startsWith('data/') && collect(reports, repository).get(path);
        if (!file) return void next();
        res.setHeader(
          'content-type',
          path.endsWith('.gz') ? 'application/gzip' : 'text/plain; charset=utf-8',
        );
        res.end(file);
      });
    },
    generateBundle() {
      for (const [fileName, source] of collect(reports, repository)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  };
}
