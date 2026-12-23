import { useEffect, useState, type ReactNode } from 'react';
import { loadPage, loadRunFiles, loadSite, type SiteData } from './data.ts';
import { Grid } from './Grid.tsx';
import { OwnRun, TimelinePage } from './TimelinePage.tsx';

function useHash(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const update = () => {
      setRoute(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}

/** Load something once per key, and say so if it fails. */
export function useLoaded<T>(key: string, load: () => Promise<T>) {
  const [state, setState] = useState<{ key: string; value?: T; error?: string }>({ key });
  useEffect(() => {
    let current = true;
    load().then(
      (value) => current && setState({ key, value }),
      (error: unknown) => current && setState({ key, error: String(error) }),
    );
    return () => {
      current = false;
    };
    // `load` is a new function on every render. The key says when to load again.
  }, [key]);
  return state.key === key ? state : { key };
}

export function Loaded<T>({
  of,
  children,
}: {
  of: { value?: T; error?: string };
  children: (value: T) => ReactNode;
}) {
  if (of.error) return <p className="notice">{of.error}</p>;
  if (of.value === undefined) return <p className="notice">Loading…</p>;
  return children(of.value);
}

/** The HTML comes from Markdown in this repository, turned into a page when the site was built. */
function Page({ path }: { path: string }) {
  const page = useLoaded(path, () => loadPage(path));
  return (
    <Loaded of={page}>
      {(html) => <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />}
    </Loaded>
  );
}

function SystemPage({ site, name }: { site: SiteData; name: string }) {
  const entry = site.systems.find((s) => s.system === name);
  if (!entry) return <p className="notice">There is no system called {name}.</p>;
  const { title, summary } = entry;
  if (!summary) {
    return (
      <>
        <h1>{title}</h1>
        <p className="lead">This report is in review. It is published once its maintainers have seen it.</p>
        <h2>What its documentation promises</h2>
        <ul className="quotes">
          {entry.claims.map((c) => (
            <li key={c.quote}>
              “{c.quote}”{' '}
              {c.url.startsWith('http') ? <a href={c.url}>documentation</a> : <code>{c.url}</code>}
            </li>
          ))}
        </ul>
      </>
    );
  }
  return (
    <>
      <h1>
        {title} <span className="version">{summary.version}</span>
      </h1>
      <p className="lead">
        {summary.runs} runs, {summary.minutes} minutes under load. Published on {summary.published}.
      </p>
      <h2>Histories</h2>
      <ul className="runs">
        {summary.histories.map((h) => (
          <li key={h.id}>
            <a href={`#/run/${name}/${h.id}`}>{h.id}</a>
            <span>
              {h.workload} under {h.faults}, seed {h.seed}
            </span>
            <span className="raw">
              {['history.jsonl.gz', 'ledger.jsonl.gz', 'meta.json'].map((f) => (
                <a key={f} href={`./data/${name}/${h.id}/${f}`} download>
                  {f.split('.')[0]}
                </a>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <Page path={`${name}/report.html`} />
    </>
  );
}

function Home({ site }: { site: SiteData }) {
  return (
    <>
      <h1>What happens to your jobs when a worker dies halfway?</h1>
      <p className="lead">
        Faultline runs job queues and durable-execution engines in small clusters. It kills, pauses and cuts
        off their machines, records everything that happens, and checks it against what each system’s own
        documentation promises.
      </p>
      <Grid site={site} />
      <p>
        Read <a href="#/methodology">how it works</a>, or <a href="#/timeline">open a run of your own</a>.
      </p>
    </>
  );
}

function View({ route: [page = '', a, b], site }: { route: string[]; site: SiteData }) {
  switch (page) {
    case 'system':
      return <SystemPage site={site} name={a ?? ''} />;
    case 'run': {
      const title = site.systems.find((s) => s.system === a)?.title;
      return (
        <TimelinePage key={b} name={b ?? ''} system={title} load={() => loadRunFiles(a ?? '', b ?? '')} />
      );
    }
    case 'timeline':
      return <OwnRun />;
    case 'methodology':
      return (
        <>
          <h1>Methodology</h1>
          <Page path="methodology.html" />
        </>
      );
    default:
      return <Home site={site} />;
  }
}

export function App() {
  const route = useHash();
  const site = useLoaded('site', loadSite);
  const wide = route[0] === 'run' || route[0] === 'timeline';
  const link = (to: string, text: string) => (
    <a href={`#/${to}`} aria-current={route[0] === to ? 'page' : undefined}>
      {text}
    </a>
  );
  return (
    <>
      <header className={wide ? 'wide' : undefined}>
        <a className="brand" href="#/">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <path d="M2 11h11l6 10h11" />
          </svg>
          Faultline
        </a>
        <nav>
          {link('', 'Results')}
          {link('timeline', 'Timeline')}
          {link('methodology', 'Methodology')}
          {site.value && <a href={site.value.repository}>Source</a>}
        </nav>
      </header>
      <main className={wide ? 'wide' : undefined}>
        <Loaded of={site}>{(data) => <View route={route} site={data} />}</Loaded>
      </main>
    </>
  );
}
