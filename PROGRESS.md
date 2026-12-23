# Progress

## 1. Scaffold and CI

- **Built:** pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest (a `unit` and a `docker` project), licence, README and methodology skeletons, GitHub Actions workflow.
- **Try it:** `pnpm install`, then `pnpm faultline --help`.
- **Checks:** lint, typecheck and unit tests pass locally. The GitHub workflow has not run yet because there is no remote.
- **Notes:** TypeScript is held at 6.0 because `typescript-eslint` 8 does not support 7 yet. `packages/shrink` and `packages/checkers` are placeholders.

## 2. Cluster runner and witness ledger

- **Built:** one Compose project per run, labelled networks and containers, log collection, teardown on success, error, Ctrl-C and SIGTERM. The witness database sits on its own network. Echo, a small correct queue, exercises it all.
- **Safety:** remote Docker daemons are refused, and so are cluster definitions that could reach the host or the witness.
- **Try it:** `pnpm faultline run --system echo --duration 1m`. `pnpm faultline cleanup` removes leftovers if the controller itself is killed with SIGKILL.
- **Tests:** `pnpm test:docker` checks that a normal run and an interrupted run leave no containers, networks or volumes.

## 3. The nemesis

- **Built:** `kill`, `pause`, `partition` and `restart-db`, each with an undo; seeded schedules; a full heal at the end of every run.
- **Tests:** each fault is applied and undone on a live cluster and its effect observed from outside. The nemesis is shown to refuse the witness, the control node, other runs' containers and unsafe containers.
- **Fixed on the way:** seeds 1 and 2 first gave the same schedule because of a weak seed hash. There is now a test over 1,000 neighbouring seeds.
- **Limitation:** partitions can only isolate workers for now, because database images have no iptables.

## 4. Adapter protocol, workloads and history

- **Built:** `packages/protocol`, the adapter kit in `adapters/kit`, a template in `adapters/_template`, the jobs and workflows workloads, and `faultline conformance`.
- **Choice:** workers append history to a shared volume. See the methodology for why.
- **Results:** Echo conforms on both workloads.

## 5. Checkers, first set

- **Built:** checkers for lost work, duplicates, concurrency limits, retry bounds, early starts and deduplication; guarantee files that decide what counts as a violation; `faultline check`.
- **Tests:** 10,000 generated cases for each property, both clean and with planted anomalies, plus a comparison of the concurrency sweep with a brute-force count.
- **Fixed on the way:** the tests found a false alarm. A job collapsed into one that later ended up failed was reported as lost.
- **Fixed on the way:** fast-check 5 returns a promise from `assert`, so unawaited property tests passed silently. The linter now rejects unawaited promises in tests.

## 6. Positive controls and the v0.1 review

- **Built:** `controls/ack-first-queue`, `controls/no-lock-queue` and `faultline controls`.
- **Results, 10 seeds each, 30 s per run:** `ack-first-queue` was caught by `no_lost_work` on 10 of 10 runs (median 25 lost jobs). `no-lock-queue` was caught by `at_most_n_runs` on 10 of 10 runs (median 278 duplicates). Echo showed no violations.
- **Nemesis review:** one problem found and fixed. `faultline cleanup --run ""` would have removed every run's containers.

## 7. Guarantee registry

- **Built:** guarantee files for BullMQ and pg-boss, with claims, allowances and ambiguities. `faultline quotes` downloads each documentation page at the recorded commit and checks that the quote is really there. The unit tests validate every file, so CI does too.
- **Results:** all quotes confirmed. Links point at the rendered pages; the check runs against their source files on GitHub, because the documentation hosts are not reachable from the build machine.
- **Ambiguities recorded:** whether the global concurrency limits of BullMQ and pg-boss cover workers that lost contact but are still running. The lenient reading is used.

## 8. BullMQ adapter

- **Setup:** BullMQ 6.9.0 on Redis 7 with AOF and `noeviction`, three workers, default lock and stall settings.
- **Conformance:** passes.
- **Smoke runs, seed 42, 2 minutes each:** kill, pause for 35 to 45 s, partition for 20 to 45 s, Redis restart. No violations.
- **Triage:** under a partition, 3 of 1,084 jobs were attempted 5 times with a maximum of 4. _Documented behaviour._ The cut-off worker could not report the failed attempt, so BullMQ repeated it under the same number after the job stalled. The first version of the claim counted this as a violation, which was too strict, and has been corrected.

## 9. pg-boss adapter

- **Setup:** pg-boss 12.43.0 on PostgreSQL 16, three workers, heartbeat of 30 s as recommended for quick tasks, default monitoring intervals.
- **Conformance:** passes.
- **Smoke runs, seed 42, 2 minutes each:** the same four fault mixes. No violations.
- **Triage:** 13 of 965 jobs completed twice around database restarts, and 1 of 1,082 under a partition. _Documented behaviour_: pg-boss promises at-least-once delivery.

## 10. Temporal adapter and workflow checkers

- **Setup:** Temporal 1.29 with PostgreSQL 16 for storage, TypeScript SDK 1.28.0, three workers with pre-bundled workflow code, Start-To-Close Timeout of 10 s, default retry policy.
- **Built:** checkers for lost workflows, completed steps that run again, activity executions and duplicate starts, each with 10,000 generated histories.
- **Conformance:** passes.
- **Smoke runs, seed 42, 2 minutes each:** kill, pause, partition, database restart, server kill. No violations.
- **Triage:** 1 to 6 activities per run executed twice. _Documented behaviour_: activities are at-least-once. Under long pauses, 5 activities started after their workflow had moved on. _Documented behaviour_: the paused worker had been given them before they timed out.
- **Fixed on the way:** the harness was too heavy. It asked about every open workflow once a second and ran Temporal at a rate that overloaded the machine. It now asks in small batches, defaults to 2 workflows per second, and records host pressure with each run so that an overloaded run says so.

## 11. Shrinker and reproduction rate

- **Built:** `faultline shrink` and `faultline repro`. A reproducer file holds the versions, configuration, workload, remaining faults and the command to run it.
- **Results on schedules of 20 faults:** `ack-first-queue` went down to one kill in 11 runs, and the finding came back in 10 of 10 repeats. `no-lock-queue` went down to no faults at all in 2 runs, and came back in 10 of 10. The second is right: that queue is broken without any help.

## 12. Draft reports

- **Built:** `faultline report --system <name>` writes `reports/<name>/draft.md` from the saved runs: setup, quoted promises, run volume, measured distributions, findings with timelines, triage and recommendations. Drafts are not tracked by git.
- **Safeguard:** violations stay out of the draft unless `reports/<name>/triage.yaml` classes them as a harness bug or a misconfiguration. They go to `private/disclosures/` instead, which git ignores.
- **Drafts so far:** BullMQ, pg-boss and Temporal, from the smoke runs only. None has a suspected violation.
- **Long runs:** `scripts/long-runs.sh` is ready but has not been run. See **Needs you**.

## Needs you

- Create the GitHub repository and push, so CI runs.
- Run the long runs on a machine that does nothing else, 9 hours in all: `scripts/long-runs.sh 3 bullmq pg-boss temporal`. It rewrites the drafts at the end. Until then they rest on two-minute smoke runs, which is not enough to publish.
- Read the drafts, send them to the maintainers, and decide when to publish. Nothing is published before that.

## Blocked

Nothing.

## Ideas

Nothing yet.
