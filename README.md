# Faultline

A correctness lab for job queues and durable-execution engines, in the style of [Jepsen](https://jepsen.io).

> **Status:** v0.1. The lab works and catches its planted bugs. No third-party system has been tested yet.

## What it is

Faultline runs a job queue or workflow engine in a small Docker cluster, injects real faults, records every operation and every side effect, and checks the result against what the system's own documentation promises.

## How it works

1. **Cluster.** Each run starts a fresh cluster: the system under test, several workers, and a separate _witness_ database that is never faulted.
2. **Workload.** Jobs or workflows are sent at a fixed rate. Every side effect a worker performs is written to the witness.
3. **Faults.** The nemesis kills and pauses processes, cuts networks and restarts databases, on a schedule generated from a seed.
4. **Check.** Everything is healed, the system gets time to finish, and checkers compare the history and the ledger with the documented guarantees.

Faults only ever act inside containers that belong to the current run. Your machine's own network, clock and processes are never touched.

## Quick start

You need Linux (or WSL2) with Docker and Compose, Node.js 22 or later, and pnpm.

```bash
pnpm install
```

Run the reference queue for a minute while killing and partitioning its workers:

```bash
pnpm faultline run --system echo --faults kill,partition --duration 1m --seed 42
```

Check that the lab still catches two queues that are broken on purpose:

```bash
pnpm faultline controls --seeds 2
```

Each run is saved in `runs/<run id>/` and can be checked again with `pnpm faultline check <run id>`. All commands are listed by `pnpm faultline --help`.

Behind a proxy that inspects TLS, set `HTTPS_PROXY` and point `FAULTLINE_BUILD_CA` at its CA bundle before the first run.

## Systems tested

| System                                               | Kind            | Status                                 |
| ---------------------------------------------------- | --------------- | -------------------------------------- |
| [Echo](adapters/echo/README.md)                      | Reference queue | No violations                          |
| [Ack-first queue, no-lock queue](controls/README.md) | Planted bugs    | Caught on every run, as they should be |

## Methodology

See [docs/methodology.md](docs/methodology.md).

## Fairness and disclosure

- Each system is judged only against its own documentation, quoted with a link.
- Behaviour the documentation allows is measured, not reported as a bug.
- A suspected violation goes to the maintainers privately first. The public default is a 90-day window.

## Contributing

Run `pnpm lint`, `pnpm typecheck` and `pnpm test` before opening a pull request. If you touched clusters or faults, also run `pnpm test:docker`.

## Licence

[Apache-2.0](LICENSE)
