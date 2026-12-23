# Changelog

## 0.2.0

The first real systems.

- Adapters and guarantee files for BullMQ, pg-boss and Temporal. Every quote can be checked against the documentation's source with `faultline quotes`.
- Checkers for workflow engines: lost workflows, completed steps that run again, step executions and duplicate starts.
- `faultline shrink` reduces a failing run to the faults that matter, and `faultline repro` measures how often a finding comes back.
- `faultline report` drafts a report from saved runs. Suspected violations are kept out of it.
- New faults: clock skew, latency, dropped connections, full disks and PostgreSQL failover.
- Runs record host pressure, and warn when the host was overloaded.

## 0.1.0

The lab, proven on planted bugs.

- Throwaway Docker clusters with a witness database that faults cannot reach.
- Seeded fault schedules: kill, pause, partition, database restart.
- An adapter protocol, an adapter kit, a template and a conformance check.
- Checkers for lost work, duplicates, concurrency limits, retry bounds, early starts and deduplication.
- Guarantee files, so that only a broken documented claim counts as a violation.
- Two broken queues as positive controls, and a correct one as a reference.
