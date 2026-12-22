# Progress

## 1. Scaffold and CI

- **Built:** pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest (a `unit` and a `docker` project), licence, README and methodology skeletons, GitHub Actions workflow.
- **Try it:** `pnpm install`, then `pnpm faultline --help`.
- **Checks:** lint, typecheck and unit tests pass locally. The GitHub workflow has not run yet because there is no remote.
- **Notes:** TypeScript is held at 6.0 because `typescript-eslint` 8 does not support 7 yet. `packages/shrink` and `packages/checkers` are placeholders.

## Needs you

- Create the GitHub repository and push, so CI runs.

## Blocked

Nothing.

## Ideas

Nothing yet.
