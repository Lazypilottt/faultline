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

## 13. More faults

- **Built:** clock skew with libfaketime, latency and dropped connections with Toxiproxy, a full disk, and PostgreSQL failover with a synchronous standby. Each has an undo, and a test on a live cluster that looks at the effect from outside.
- **Smoke runs, seed 42, 2 minutes each:** all five on Echo and on pg-boss, and failover on DBOS and Graphile Worker as well. No violations.
- **Triage:** some jobs completed twice when the disk was full or connections were dropped (up to 39 of about 1,000 per run). _Documented behaviour._
- **Harness bug, found here:** a failover could start while the last one was still being undone, because the schedule leaves two seconds and a failed primary can take longer. Two of eight failovers failed because of it, and a standby that was still catching up could have been promoted. The nemesis now waits. All failover runs were repeated.
- **Not built:** Redis with Sentinel. BullMQ's documentation says little about it, and Celery is tested on RabbitMQ.

## 14. Six more systems

- **Built:** adapters and guarantee files for Celery, DBOS, Graphile Worker, Hatchet, Inngest and Restate, and a Python kit. All quotes are confirmed against the source of the documentation.
- **Conformance:** passes for every system and workload.
- **Smoke runs, seed 42, 2 minutes each:** kill, pause for 35 to 45 s, partition for 20 to 45 s, database restart, and a killed server where there is one. BullMQ, pg-boss and Temporal were repeated with the final harness.
- **Triage:** see `reports/<system>/triage.yaml`. It leaves out findings that may break a claim.
- **Reported on 23 December 2026:** [celery/celery#11308](https://github.com/celery/celery/issues/11308), a worker that quits when it reconnects to RabbitMQ, and a comment on [inngest/inngest#5335](https://github.com/inngest/inngest/issues/5335), events that are lost while the server starts. Both went straight to the public issue trackers. Neither is a security problem, and other people had already reported most of the second one.
- **Harness bugs, found here:** DBOS workflows seemed to be stuck. A stopped container had taken the database's name out of Docker's DNS, which no real crash does. Databases and servers now keep their container while they are down. Inngest seemed to lose its first workflows, but they had been sent before its workers were registered.
- **Looked at twice:** 47 of 240 Hatchet workflows had not started five minutes after a partition. In a second run that waited for over an hour, all of them finished once their execution timeout had passed. _Documented behaviour._
- **Built from source here:** Hatchet's server images, because the build machine cannot reach GitHub's container registry. They come from the tag v0.126.5. With `FAULTLINE_HATCHET_IMAGES` unset, the official images are used, and that has not been tried.

## 15. Agent runs

- **Built:** a mock LLM with an OpenAI-compatible API, a mock payments API with idempotency keys, the agent workload in two styles for five engines, and checkers for repeated LLM calls and double charges.
- **Runs:** each engine and style once, seed 42, 4 minutes, 480 agents, the same 46 kills. All agents finished on every engine.
- **Results:** in the naive style, every engine charged some customers twice. In the recommended style, none did, and the idempotency key stopped 5 to 11 second charges per run. LLM calls were repeated in both styles, but about half as often in the recommended one. All of it is _documented behaviour_. The numbers are in the draft reports.
- **Not built:** the optional run against a real LLM. It needs your key, a budget and your go-ahead.

## 16. CI mode

- **Built:** `faultline ci`, a GitHub Action, [its documentation](docs/ci-mode.md), and two example apps.
- **Results, seed 1:** both correct examples pass. The broken BullMQ app fails with 20 lost e-mails, the broken Temporal app with 11 double charges and 12 double shipments.
- **On GitHub:** the first run found two bugs in the Action. It looked for pnpm before that was installed, and the upload of a failed run refused a path with a dot in it. Both are fixed. The CI workflow tries the Action on all four configs, and all of them end as they should.

## 17. The site and the timeline viewer

- **Built:** the site in `site/`, the timeline viewer, `faultline publish` and a workflow for GitHub Pages.
- **What is public:** only what is committed in `reports/`. So far that is Echo and the two planted bugs. All nine third-party systems are shown as "in review".
- **Speed:** a history of 120,001 events opens in 0.6 s, and hovering, zooming and dragging stay at 60 frames per second in headless Chromium.
- **Yours to judge:** how it looks. `pnpm site:dev` starts it.

## 18. Release

- **Done:** README, contribution guide, security policy, changelog and version 1.0.0.
- **Drafted for you:** a launch article in `docs/blog-draft.md`, which git ignores because it has numbers that the maintainers have not seen, and a [script for the demo video](docs/demo-script.md).
- **In the README:** two short recordings and four screenshots. The only findings in them are those of our own queue with the planted bug. The terminal output is from a real run. The waiting is sped up, and the colours and the typing were added.
- **Positive controls, 10 seeds each:** both caught on 10 of 10 runs, with 23 lost jobs and 245 duplicates per run (median). Ten Echo runs, which cover every kind of fault, showed no violations.
- **Fixed in the final review:** git ignored the published histories, because the pattern for local runs matched them too. Links in the reports of our own queues were broken. Timelines listed faults on workers that had nothing to do with the story. A finding that breaks no claim was explained with "undefined", and the test had skipped that case.
- **Not done, because it is yours to do:** publishing anything, and everything in the list below.

## Needs you

In this order:

1. **Follow the two reports**, [celery/celery#11308](https://github.com/celery/celery/issues/11308) and [inngest/inngest#5335](https://github.com/inngest/inngest/issues/5335), and answer questions. What the maintainers say decides how the findings are classed in `reports/celery/triage.yaml` and `reports/inngest/triage.yaml`. The report on Inngest must credit the people who found the rest of #5335.
2. **Push the tags** `v0.1.0`, `v0.2.0` and `v1.0.0`. The branch is on GitHub and CI passes, but the tags are not there yet, and `docs/ci-mode.md` refers to `v1.0.0`.
3. **Turn on private vulnerability reporting**, which `SECURITY.md` refers to: Settings, Advanced Security.
4. **Turn on GitHub Pages:** Settings, Pages, Source: "GitHub Actions". The site is then built on every push to `main` that changes it. Until then, the Site workflow fails in its last step.
5. **Run the long runs** on a machine that does nothing else, three hours per system: `scripts/long-runs.sh 3 bullmq celery dbos graphile-worker hatchet inngest pg-boss restate temporal`. It writes the drafts anew. Until then they rest on two-minute runs, which is not enough to publish.
6. **Send the drafts to the maintainers** and give them time, 90 days by default. Their answer goes into `response` in `reports/<system>/triage.yaml`.
7. **Publish**, one system at a time, once you are happy: `pnpm faultline publish --system <name>`, then commit. Until then the site says "in review".
8. **Try Hatchet's official images.** Here they were built from source.
9. **Record the demo video** with your voice, if you want one. Two short silent ones are in the README already. Then post the article when the reports are out.
10. **Optional:** a run against a real LLM, with your key and a budget. This is not built. Offering `faultline ci` to a few open-source projects as pull requests.

## Blocked

Nothing.

## Ideas

- Partitions and clock skew in CI mode. It has kills, pauses, restarts, latency and dropped connections.
- Redis with Sentinel, and BullMQ or Celery on it.
- Server clusters with more than one node, for the engines that have them.
- Triage per run and not only per kind of finding, so that one harmless case cannot speak for another.
