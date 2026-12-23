import { properties, type Property } from '@faultline/checkers/properties';
import type { CellState, SiteData, SystemEntry } from './data.ts';

/** Which properties belong together, and what to call them in a narrow column. */
const groups: { title: string; columns: [Property, string][] }[] = [
  {
    title: 'Jobs',
    columns: [
      ['no_lost_work', 'No lost work'],
      ['at_most_n_runs', 'Runs once'],
      ['dedup_key_suppresses', 'Dedup'],
      ['no_early_start', 'Not early'],
      ['retry_bound', 'Retry limit'],
      ['concurrency_limit', 'Concurrency'],
    ],
  },
  {
    title: 'Workflows',
    columns: [
      ['workflow_completes', 'Completes'],
      ['step_not_rerun', 'Steps kept'],
      ['activity_runs', 'Step once'],
      ['workflow_dedup', 'Dedup'],
    ],
  },
  {
    title: 'Agent runs',
    columns: [
      ['llm_calls_once', 'LLM paid once'],
      ['charged_once', 'Charged once'],
    ],
  },
];

type State = CellState | 'broken' | 'review' | 'none';

const states: Record<State, { icon: string; label: string; explain: string }> = {
  held: {
    icon: '✓',
    label: 'held',
    explain: 'The documentation promises it, and no run broke it. A number counts exceptions that it allows.',
  },
  measured: {
    icon: '~',
    label: 'measured',
    explain: 'The documentation makes no such promise. The number says how often it did not hold.',
  },
  disclosure: { icon: '◆', label: 'under disclosure', explain: 'Being discussed with the maintainers.' },
  explained: { icon: '!', label: 'see report', explain: 'It broke, but because of the setup.' },
  broken: {
    icon: '✕',
    label: 'broken',
    explain: 'A queue of our own that is broken on purpose, and was caught.',
  },
  review: {
    icon: '○',
    label: 'in review',
    explain: 'Promised, and tested. The report is not published yet.',
  },
  none: { icon: '', label: 'not promised or not tested', explain: '' },
};

function cell(entry: SystemEntry, property: Property): { state: State; note?: string } {
  const { summary } = entry;
  if (!summary) return { state: entry.claims.some((c) => c.property === property) ? 'review' : 'none' };
  const result = summary.results.find((r) => r.property === property);
  if (!result) return { state: 'none' };
  if (result.state === 'explained' && entry.brokenOnPurpose === property) return { state: 'broken' };
  if (result.state === 'disclosure' || result.state === 'explained') return { state: result.state };
  if (result.expected === 0)
    return { state: result.state, ...(result.state === 'measured' && { note: '0%' }) };
  const share = (100 * result.expected) / result.checked;
  return { state: result.state, note: `${share < 0.01 ? '<0.01' : share.toFixed(share < 1 ? 2 : 1)}%` };
}

function Rows({ systems, title }: { systems: SystemEntry[]; title: string }) {
  if (systems.length === 0) return null;
  return (
    <tbody>
      <tr className="section">
        <th colSpan={13} scope="rowgroup">
          {title}
        </th>
      </tr>
      {systems.map((s) => (
        <tr key={s.system}>
          <th scope="row">
            <a href={`#/system/${s.system}`}>{s.title}</a>
            <span className="version">{s.summary?.version}</span>
          </th>
          {groups.flatMap((g) =>
            g.columns.map(([property], i) => {
              const { state, note } = cell(s, property);
              const { icon, label, explain } = states[state];
              return (
                <td
                  key={property}
                  className={`${state}${i === 0 ? ' first' : ''}`}
                  title={`${s.title}: ${properties[property]}\n${label}${note ? ` (${note})` : ''}. ${explain}`}
                >
                  <span aria-hidden="true">{icon}</span>
                  <span className="hidden">{label}</span>
                  {note && <small>{note}</small>}
                </td>
              );
            }),
          )}
        </tr>
      ))}
    </tbody>
  );
}

export function Grid({ site }: { site: SiteData }) {
  const { systems } = site;
  const used = new Set(
    systems.flatMap((s) => groups.flatMap((g) => g.columns.map(([p]) => cell(s, p).state))),
  );
  return (
    <figure className="grid">
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <td />
              {groups.map((g) => (
                <th key={g.title} colSpan={g.columns.length} scope="colgroup" className="first">
                  {g.title}
                </th>
              ))}
            </tr>
            <tr>
              <td />
              {groups.flatMap((g) =>
                g.columns.map(([property, short], i) => (
                  <th
                    key={property}
                    scope="col"
                    title={properties[property]}
                    className={i === 0 ? 'first' : ''}
                  >
                    {short}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <Rows title="Systems" systems={systems.filter((s) => !s.own)} />
          <Rows title="Our own queues, to test the tests" systems={systems.filter((s) => s.own)} />
        </table>
      </div>
      <figcaption>
        {(Object.keys(states) as State[])
          .filter((s) => s !== 'none' && used.has(s))
          .map((s) => (
            <span key={s} className={s}>
              <b aria-hidden="true">{states[s].icon}</b> <strong>{states[s].label}</strong>{' '}
              {states[s].explain}
            </span>
          ))}
        <span>An empty cell means that it is not promised, or not tested.</span>
      </figcaption>
    </figure>
  );
}
