# No-lock queue (planted bug): report

## Setup

- **Version:** 1
- **Images:** `faultline/no-lock-queue@sha256:07fc5405df6537a6fc751c11181d5e7f8e9f5b8fa54c53b0aff5f5064e27daa3`, `postgres@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`
- **Nodes:** control (control), db (db), witness (witness), worker-1 (worker), worker-2 (worker), worker-3 (worker)
- **Host:** Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, 16087 MB, Linux 6.18.44-fc-v5705
- **Adapter:** [controls/no-lock-queue](../../controls/no-lock-queue)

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
| none | 10 | 5 min | 6,000 | 0 | 0 |

## Results

| Property | Items checked | Result | Expected anomalies | Rate |
| --- | --- | --- | --- | --- |
| Every acknowledged job runs to completion or ends in a failed state the system reports. | 6,000 | held in every run | 0 | 0% |
| A job completes at most n times. | 6,000 | see findings | 2509 | 41.817% |
| A failing job is not attempted more often than configured. | 6,000 | measured only, no claim about these runs | 0 | 0% |

"Held" means that no run broke the promise. It does not prove that none ever will.

## Distributions

**Completions per job**

| Faults | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 13 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | 3491 | 1557 | 635 | 225 | 58 | 15 | 11 | 3 | 2 | 2 | 1 |

**Executions per job, failed and interrupted ones included**

| Faults | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 13 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | 3491 | 1557 | 635 | 225 | 58 | 15 | 11 | 3 | 2 | 2 | 1 |

## Findings

### at_most_n_runs/duplicate

- **Seen:** 2,509 times in 10 of 10 runs
- **Under:** none
- **Triage:** planted bug. Workers pick a job without locking it, so two of them can run the same one.

Example, from run `no-lock-queue-261223044647-np78` (seed 2): job-0 completed 2 times, on worker-1, worker-3.

```text
    0.000 s  enqueue job-0 sent
    0.004 s  enqueue job-0 acknowledged
    0.012 s  worker-1 starts job-0 attempt 1
    0.013 s  worker-3 starts job-0 attempt 1
    0.358 s  worker-1 completes job-0 attempt 1
    0.358 s  worker-3 completes job-0 attempt 1
```

## Recommendations for operators

None yet.

## Reproduce

Check out Faultline at `a9a5d299ca26` and repeat any run with its own workload and faults:

```bash
pnpm faultline repro <run>
```

A seed fixes the workload and the fault schedule, but not every interleaving, so timings differ between runs.
