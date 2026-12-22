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

## Needs you

- Create the GitHub repository and push, so CI runs.

## Blocked

Nothing.

## Ideas

Nothing yet.
