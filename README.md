# Faultline

A correctness lab for job queues and durable-execution engines, in the style of [Jepsen](https://jepsen.io).

> **Status:** early development. Nothing has been tested yet.

## What it is

Faultline runs a job queue or workflow engine in a small Docker cluster, injects real faults, records every operation and every side effect, and checks the result against what the system's own documentation promises.

## How it works

_To be written as the pieces land._

## Quick start

```bash
pnpm install
```

```bash
pnpm faultline --help
```

## Systems tested

None yet.

## Methodology

See [docs/methodology.md](docs/methodology.md).

## Fairness and disclosure

- Each system is judged only against its own documentation, quoted with a link.
- Behaviour the documentation allows is measured, not reported as a bug.
- A suspected violation goes to the maintainers privately first. The public default is a 90-day window.

## Contributing

Run `pnpm lint`, `pnpm typecheck` and `pnpm test` before opening a pull request.

## Licence

[Apache-2.0](LICENSE)
