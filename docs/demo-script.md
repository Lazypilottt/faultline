# Demo script

A 90-second video in three parts. Every command below was run as written, and the output is what it printed.

## Before recording

```bash
pnpm install
```

```bash
pnpm faultline run --system ack-first-queue --faults none --duration 5s
```

```bash
pnpm faultline run --system dbos --workload agents --faults none --duration 5s
```

The last two build the images, so that the recording does not have to wait for them. Use a large terminal font, a light theme, and a window next to it with the site open (`pnpm site:dev`).

Part 1 takes 45 seconds in real time, part 2 about 4 minutes and part 3 just over 2 minutes. Cut or speed up the waiting, and say so on the screen ("4 min, sped up").

## 0:00 to 0:30: a planted bug is caught

> "This queue has a bug that I put there. It marks a job as done before running it. Usually nobody would notice."

```bash
pnpm faultline run --system ack-first-queue --faults kill,pause,partition --seed 7 --duration 30s --intensity 40
```

> "Faultline starts it with three workers, sends 300 jobs, and breaks things eight times."

```text
VIOLATION (high): no_lost_work/lost, 13 found
  claim never-lost: "every job runs exactly once"
  e.g. job-52 was acknowledged but never completed (1 execution started); the system reports it as completed
```

> "13 jobs are gone, and the queue says all of them are done."

Drop the run's `history.jsonl`, `ledger.jsonl` and `findings.json` on the site's Timeline page and choose the first finding.

> "Here is one of them. The worker takes the job, the worker is killed, and nobody ever picks the job up again."

## 0:30 to 0:50: the schedule is shrunk

> "Which of the eight faults mattered?"

```bash
pnpm faultline shrink <run id>
```

```text
no_lost_work/lost: 8 faults reduced to 1, in 11 runs
  at 2933 ms: kill worker-2 for 534 ms
```

> "One. A single worker, gone for half a second. That is a bug report that somebody can work with."

## 0:50 to 1:25: an agent charges twice

> "Now something that people really run: an AI agent. It asks a model for a plan, looks up an order, charges the customer and writes a confirmation. First the obvious way: the whole agent is one step."

```bash
pnpm faultline run --system dbos --workload agents --style naive --faults kill --seed 7 --duration 45s --intensity 24
```

```text
measurement: charged_once/charged-again, 4 found
  documented: "steps get at-least-once guarantees and workflow outcomes are persisted exactly-once."
  e.g. agent-22 charged its customer 2 times for order-22
```

> "Four customers paid twice. This is not a bug in the engine. Its documentation says that a step can run again. Every engine we tried says so."

> "So do what the documentation says: make every action its own step, and send the charge with an idempotency key."

```bash
pnpm faultline run --system dbos --workload agents --style recommended --faults kill --seed 7 --duration 45s --intensity 24
```

```text
checked charged_once: 90 items, {"chargesPerRun":{"1":90},"crashes":14,"extraCharges":0, …}
```

> "The same agents and the same 14 crashes. Nobody pays twice."

## 1:25 to 1:30: end

> "Faultline. Break your queue before production does."

Show the address of the repository.

## Notes

- Faults come at the same moments with the same seed, but real systems never run in exactly the same way twice. The counts will differ a little. Read out what is on the screen.
- `--system` takes any engine that supports agents: `dbos`, `hatchet`, `inngest`, `restate` or `temporal`. DBOS is used here because it starts fastest. Say clearly that the double charge is documented behaviour, whichever engine is on the screen.
