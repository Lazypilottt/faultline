# Changelog

## 1.0.0

More systems, agents, and your own code.

- Adapters and guarantee files for Celery, DBOS, Graphile Worker, Hatchet, Inngest and Restate, and a kit for adapters in Python.
- A workload of AI agent runs, with a mock LLM and a mock payments API. It counts repeated LLM calls and double charges, in a naive style and in the one that each engine's documentation recommends.
- `faultline ci` and a GitHub Action run a team's own workers under faults and fail if their expectations are broken. There are two example apps.
- A results site, and a timeline viewer that opens runs with more than 100,000 events.
- `faultline publish` writes a system's report and selected histories for the site.
- A database or server that is down keeps its name and address, as a real machine would.
- Fixed: the failover fault often timed out, because the proxy waited for connections to a primary that was gone.
- Fixed: a fault could start while the one before it on the same node was still being undone. For failovers, this could have lost committed rows and blamed the system under test.

## 0.2.0

The first real systems.

- Adapters and guarantee files for BullMQ, pg-boss and Temporal. Every quote can be checked against the documentation's source with `faultline quotes`.
- Checkers for workflow engines: lost workflows, completed steps that run again, step executions and duplicate starts.
- `faultline shrink` reduces a failing run to the faults that matter, and `faultline repro` measures how often a finding comes back.
- `faultline report` drafts a report from saved runs. Suspected violations are kept out of it.
- New faults: clock skew, latency, dropped connections, full disks and PostgreSQL failover.
- Runs record host pressure, and warn when the host was overloaded.

Known issue: the PostgreSQL failover fault often times out.

## 0.1.0

The lab, proven on planted bugs.

- Throwaway Docker clusters with a witness database that faults cannot reach.
- Seeded fault schedules: kill, pause, partition, database restart.
- An adapter protocol, an adapter kit, a template and a conformance check.
- Checkers for lost work, duplicates, concurrency limits, retry bounds, early starts and deduplication.
- Guarantee files, so that only a broken documented claim counts as a violation.
- Two broken queues as positive controls, and a correct one as a reference.
