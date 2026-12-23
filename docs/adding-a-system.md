# Adding a system

An adapter is a small program that speaks to one queue or engine through its own SDK. Faultline does the rest: clusters, load, faults, history, checks and reports. An adapter for a job queue is about 150 lines.

This page goes from an empty folder to a draft report. [adapters/pg-boss](../adapters/pg-boss) is a good example of a job queue, [adapters/temporal](../adapters/temporal) of an engine with a server, and [adapters/celery](../adapters/celery) of one in Python.

## 1. Read the documentation

Do this first. Look for what the system promises about delivery, retries, deduplication, delays, concurrency, timeouts and recovery, and for the settings it recommends in production. Write each promise into `guarantees/<system>.yaml`:

```yaml
system: example
versions: '^3.0.0'
claims:
  - id: at-least-once
    property: no_lost_work
    quote: >-
      Every job is delivered at least once.
    url: https://example.com/docs/delivery
    source: https://github.com/example/example/blob/<commit>/docs/delivery.md
    retrieved: 2026-12-22
allowances:
  - property: at_most_n_runs
    quote: >-
      A job may run again if its worker crashes.
    url: https://example.com/docs/delivery
    retrieved: 2026-12-22
```

- **Quote word for word.** `pnpm faultline quotes` downloads every `source` and checks that the quote is there.
- **Never make a claim stronger than it is.** If it only holds under conditions, write them down: `withoutFaults: true`, `notUnder: [pause]`, `options: [dedup]`.
- **An allowance** is behaviour that the documentation says can happen. It is measured and not judged.
- **If a passage can be read in two ways**, record it under `ambiguities` and use the lenient reading.
- For workflow engines, `recommendations` holds what the documentation says about side effects. The recommended style of the agent workload has to follow it.

The properties a claim can be about are listed in [the methodology](methodology.md#properties).

## 2. Copy the template

```bash
cp -r adapters/_template adapters/example
```

Replace every "example" and add the system's packages to `package.json` with exact versions.

- **`compose.yaml`** describes the cluster: whatever the system needs, a `control` node and three workers. Pull in the ready-made services with `extends`, so that labels, networks and capabilities are right. A server of the system's own needs `faultline.role: server`, and `faultline.port` if faults should be able to slow down its connections. Use the settings that the documentation recommends for production.
- **`src/control.ts`** plays the application that hands work to the system. `enqueue` or `startWorkflow` may only resolve once the system has acknowledged the work. `finalStates` has to ask the system, not the witness.
- **`src/worker.ts`** registers the system's own worker and calls `runJob` or `runStep` from the adapter kit. Pass the attempt number that the system reports.

The kit records history and side effects. Do not catch errors that the system should see, and do not add retries of your own: you would be testing them and not the system.

## 3. Check that the adapter tells the truth

```bash
pnpm faultline conformance --system example
```

This runs each workload without faults. Everything must happen exactly as requested, down to attempt numbers and delays. Do not go on until it passes.

## 4. Smoke runs

```bash
scripts/smoke.sh example
```

These are four runs of two minutes under `kill`, `pause`, `partition` and `restart-db`, always with the same seed. For a system with a server, also try `kill:server`.

## 5. Triage

Look at every finding, whether or not Faultline calls it a violation. Suspect the harness first, then the setup, and the system last. Read the logs in `runs/<run id>/logs/` and open the run in the timeline:

```bash
pnpm site:dev
```

Write down what you concluded in `reports/<system>/triage.yaml`, then create the draft:

```bash
pnpm faultline report --system example
```

If something looks like a real violation, stop and read [SECURITY.md](../SECURITY.md). Do not put it in an issue or a pull request.

## Checklist for the pull request

- [ ] `pnpm faultline quotes` confirms every quote.
- [ ] `pnpm faultline conformance` passes for every workload that the adapter offers.
- [ ] The smoke runs are done, and the pull request says what they found. If that is a suspected violation, it says so to the maintainers in private.
- [ ] `pnpm lint`, `pnpm typecheck` and `pnpm test` pass.
