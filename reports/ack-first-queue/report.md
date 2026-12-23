# Ack-first queue (planted bug): report

## Setup

- **Version:** 1
- **Images:** `faultline/ack-first-queue@sha256:6dbd2f32517519ecbefcc783a85241363717b172b6c9a88181913e2541294cfa`, `postgres@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`
- **Nodes:** control (control), db (db), witness (witness), worker-1 (worker), worker-2 (worker), worker-3 (worker)
- **Host:** Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, 16087 MB, Linux 6.18.44-fc-v5705
- **Adapter:** [controls/ack-first-queue](../../controls/ack-first-queue)

Configuration:

```json
{}
```

## What the documentation promises

Each claim is judged only as far as the documentation makes it.

| Claim | What is checked | Documentation |
| --- | --- | --- |
| never-lost | Every acknowledged job runs to completion or ends in a failed state the system reports. | “every job runs exactly once” ([docs](../../controls/README.md)) |
| never-twice | A job completes at most n times. | “every job runs exactly once” ([docs](../../controls/README.md)) |

## Runs

10 runs, 5 min under load in total, seeds 1, 2, 3, 4, 5, 6, 7, 8, 9, 10.

| Faults | Runs | Time under load | Requests | Faults injected | Unfinished at the end |
| --- | --- | --- | --- | --- | --- |
| kill | 10 | 5 min | 6,000 | 55 | 0 |

## Results

| Property | Items checked | Result | Expected anomalies | Rate |
| --- | --- | --- | --- | --- |
| Every acknowledged job runs to completion or ends in a failed state the system reports. | 6,000 | see findings | 240 | 4.000% |
| A job completes at most n times. | 5,999 | held in every run | 0 | 0% |
| A failing job is not attempted more often than configured. | 5,999 | measured only, no claim about these runs | 0 | 0% |

"Held" means that no run broke the promise. It does not prove that none ever will.

## Distributions

**Completions per job**

| Faults | 0 | 1 |
| --- | --- | --- |
| kill | 239 | 5760 |

**Executions per job, failed and interrupted ones included**

| Faults | 1 |
| --- | --- |
| kill | 5999 |

## Findings

### no_lost_work/lost

- **Seen:** 240 times in 10 of 10 runs
- **Under:** kill
- **Triage:** planted bug. The queue acknowledges a job before running it. If the worker dies in between, the job is gone.

Example, from run `ack-first-queue-261223044317-0hsf` (seed 2): job-127 was acknowledged but never completed (1 execution started); the system reports it as completed.

```text
    6.349 s  enqueue job-127 sent
    6.350 s  enqueue job-127 acknowledged
    6.351 s  worker-1 starts job-127 attempt 1
    6.351 s  worker-1 never finishes job-127 attempt 1
    6.925 s  [fault] kill on worker-1
    9.309 s  [fault] kill on worker-1 is over
   11.102 s  [fault] kill on worker-1
   16.092 s  [fault] kill on worker-1 is over
   33.511 s  the system reports job-127 as completed
```

## Recommendations for operators

None yet.

## Reproduce

Check out Faultline at `a9a5d299ca26` and repeat any run with its own workload and faults:

```bash
pnpm faultline repro <run>
```

A seed fixes the workload and the fault schedule, but not every interleaving, so timings differ between runs.
