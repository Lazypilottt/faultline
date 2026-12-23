# Contributing

Bug reports, new adapters and better checkers are all welcome.

## Setup

You need Linux (or WSL2) with Docker and Compose, Node.js 22 or later, and pnpm. The Celery adapter also needs [uv](https://docs.astral.sh/uv/).

```bash
pnpm install
```

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test
```

If you changed clusters, faults or the adapter kit, run these too. They start real clusters and take a few minutes:

```bash
pnpm test:docker
```

```bash
pnpm faultline controls
```

For Python, run these in `adapters/celery`:

```bash
uv run ruff check ../.. && uv run mypy && uv run pytest
```

## Rules that matter here

- **A finding is a harness bug until proven otherwise.** Most surprises so far were our own mistakes.
- **Judge a system only against its own documentation**, quoted word for word. If the documentation allows something, it is not a bug.
- **Do not report a suspected violation in public.** Not in an issue, a pull request, a commit message or a test. See [SECURITY.md](SECURITY.md).
- **Checkers are pure functions.** They see a history and a ledger, never Docker or the network. A new or changed checker needs property tests with correct histories, where it must stay silent, and with planted anomalies, which it must find.
- **When the evidence leaves room for doubt, a checker stays silent.** A false alarm costs a maintainer's time and our credibility.
- **The nemesis touches only containers of its own run.** Changes to `packages/controller/src/nemesis` or to the cluster checks need a test that shows what is refused.

## New systems

Follow [docs/adding-a-system.md](docs/adding-a-system.md).
