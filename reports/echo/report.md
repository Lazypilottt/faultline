# Echo (reference queue): report

## Setup

- **Version:** 1
- **Images:** `faultline/echo@sha256:b6706baefa9620d042c5db820dc29a0ccc24025b1b8c54427e474339cd3c55b7`, `postgres@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`, `shopify/toxiproxy@sha256:a6b080af39986b863a1f7c5a3b9bacf2afeb48abab8f0eb7e243f8f7ad38c645`, `alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc`
- **Nodes:** control (control), db (db), witness (witness), worker-1 (worker), worker-2 (worker), worker-3 (worker)
- **Host:** Intel(R) Xeon(R) Processor @ 2.10GHz, 4 cores, 16087 MB, Linux 6.18.44-fc-v5705
- **Adapter:** [adapters/echo](../../adapters/echo)

Configuration:

```json
{
  "concurrencyPerWorker": 4
}
```

## What the documentation promises

Each claim is judged only as far as the documentation makes it.

| Claim | What is checked | Documentation |
| --- | --- | --- |
| at-least-once | Every acknowledged job runs to completion or ends in a failed state the system reports. | “An enqueued job is run to completion at least once, or is marked failed after its last allowed attempt.” ([docs](../../adapters/echo/README.md)) |
| workflows-at-least-once | Every acknowledged workflow runs all of its steps and ends. | “An enqueued job is run to completion at least once, or is marked failed after its last allowed attempt.” ([docs](../../adapters/echo/README.md)) _A workflow is one job._ |
| retry-limit | A failing job is not attempted more often than configured. | “An enqueued job is run to completion at least once, or is marked failed after its last allowed attempt.” ([docs](../../adapters/echo/README.md)) |
| unique-keys | Of several jobs with one deduplication key, only one runs. | “Two pending jobs never share a deduplication key.” ([docs](../../adapters/echo/README.md)) |
| delays | A delayed job does not start before its scheduled time. | “A delayed job does not start before its scheduled time.” ([docs](../../adapters/echo/README.md)) |

Behaviour the documentation allows, which is measured and not judged:

- `step_not_rerun`: “A workflow is one job. If it is interrupted, all of its steps run again, also those that were finished.” ([docs](../../adapters/echo/README.md))
- `activity_runs`: “A workflow is one job. If it is interrupted, all of its steps run again, also those that were finished.” ([docs](../../adapters/echo/README.md))
- `retry_bound`: “A job may run more than once if a worker loses its database connection while running it.” ([docs](../../adapters/echo/README.md))
- `at_most_n_runs`: “A job may run more than once if a worker loses its database connection while running it.” ([docs](../../adapters/echo/README.md))

## Runs

10 runs, 20 min under load in total, seeds 42.

| Faults | Runs | Time under load | Requests | Faults injected | Unfinished at the end |
| --- | --- | --- | --- | --- | --- |
| clock-skew | 1 | 2 min | 1,200 | 6 | 0 |
| disk-full | 1 | 2 min | 1,200 | 5 | 0 |
| drop-connections | 1 | 2 min | 1,200 | 8 | 0 |
| failover | 1 | 2 min | 1,200 | 8 | 0 |
| kill + partition | 1 | 2 min | 263 | 7 | 0 |
| kill + pause | 1 | 2 min | 1,200 | 8 | 0 |
| latency | 1 | 2 min | 1,200 | 5 | 0 |
| partition | 1 | 2 min | 1,200 | 3 | 0 |
| pause | 1 | 2 min | 1,200 | 1 | 0 |
| restart-db | 1 | 2 min | 1,200 | 8 | 0 |

## Results

| Property | Items checked | Result | Expected anomalies | Rate |
| --- | --- | --- | --- | --- |
| Every acknowledged job runs to completion or ends in a failed state the system reports. | 9,377 | held in every run | 0 | 0% |
| A job completes at most n times. | 9,378 | measured only, no claim about these runs | 42 | 0.448% |
| A failing job is not attempted more often than configured. | 9,378 | held in every run | 10 | 0.107% |
| A delayed job does not start before its scheduled time. | 1,981 | held in every run | 0 | 0% |
| Of several jobs with one deduplication key, only one runs. | 927 | held in every run | 0 | 0% |
| Every acknowledged workflow runs all of its steps and ends. | 240 | held in every run | 0 | 0% |
| A step does not run again once the workflow has moved past it. | 1,200 | measured only, no claim about these runs | 16 | 1.333% |
| A step completes at most n times. | 1,200 | measured only, no claim about these runs | 15 | 1.250% |
| Starting a workflow twice with one ID creates one execution. | 23 | measured only, no claim about these runs | 0 | 0% |

"Held" means that no run broke the promise. It does not prove that none ever will.

## Distributions

**Completions per job**

| Faults | 0 | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- | --- |
| clock-skew | 47 | 1034 | 0 | 0 | 0 | 0 |
| disk-full | 40 | 790 | 26 | 7 | 3 | 3 |
| drop-connections | 47 | 1034 | 0 | 0 | 0 | 0 |
| failover | 46 | 1002 | 0 | 0 | 0 | 0 |
| kill + partition | 0 | 0 | 0 | 0 | 0 | 0 |
| kill + pause | 47 | 1034 | 0 | 0 | 0 | 0 |
| latency | 47 | 1034 | 0 | 0 | 0 | 0 |
| partition | 47 | 1031 | 3 | 0 | 0 | 0 |
| pause | 47 | 1034 | 0 | 0 | 0 | 0 |
| restart-db | 45 | 930 | 0 | 0 | 0 | 0 |

**Executions per job, failed and interrupted ones included**

| Faults | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 9 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| clock-skew | 864 | 46 | 60 | 111 | 0 | 0 | 0 | 0 |
| disk-full | 658 | 60 | 50 | 85 | 8 | 5 | 2 | 1 |
| drop-connections | 861 | 49 | 60 | 110 | 1 | 0 | 0 | 0 |
| failover | 835 | 46 | 58 | 106 | 3 | 0 | 0 | 0 |
| kill + partition | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| kill + pause | 864 | 46 | 60 | 111 | 0 | 0 | 0 | 0 |
| latency | 864 | 46 | 60 | 111 | 0 | 0 | 0 | 0 |
| partition | 861 | 49 | 60 | 109 | 2 | 0 | 0 | 0 |
| pause | 864 | 46 | 60 | 111 | 0 | 0 | 0 | 0 |
| restart-db | 777 | 48 | 51 | 98 | 1 | 0 | 0 | 0 |

**Completions per workflow step**

| Faults | 1 | 2 | 3 |
| --- | --- | --- | --- |
| clock-skew | 0 | 0 | 0 |
| disk-full | 0 | 0 | 0 |
| drop-connections | 0 | 0 | 0 |
| failover | 0 | 0 | 0 |
| kill + partition | 1185 | 10 | 5 |
| kill + pause | 0 | 0 | 0 |
| latency | 0 | 0 | 0 |
| partition | 0 | 0 | 0 |
| pause | 0 | 0 | 0 |
| restart-db | 0 | 0 | 0 |

**Executions per workflow step, interrupted ones included**

| Faults | 1 | 2 | 3 |
| --- | --- | --- | --- |
| clock-skew | 0 | 0 | 0 |
| disk-full | 0 | 0 | 0 |
| drop-connections | 0 | 0 | 0 |
| failover | 0 | 0 | 0 |
| kill + partition | 1184 | 11 | 5 |
| kill + pause | 0 | 0 | 0 |
| latency | 0 | 0 | 0 |
| partition | 0 | 0 | 0 |
| pause | 0 | 0 | 0 |
| restart-db | 0 | 0 | 0 |

**How late delayed jobs start, in ms** (lowest to highest over the runs)

| Faults | Runs | Median | 95% | 99% | Latest |
| --- | --- | --- | --- | --- | --- |
| clock-skew | 1 | 11 | 50 | 64 | 73 |
| disk-full | 1 | 13 | 53 | 68 | 80 |
| drop-connections | 1 | 49 | 45856 | 50509 | 50853 |
| failover | 1 | 22668 | 74120 | 78987 | 79216 |
| kill + pause | 1 | 14 | 66 | 151 | 312 |
| latency | 1 | 25237 | 42757 | 44082 | 47465 |
| partition | 1 | 30 | 284 | 516 | 602 |
| pause | 1 | 15 | 61 | 72 | 82 |
| restart-db | 1 | 45 | 45613 | 50380 | 50827 |

## Findings

### at_most_n_runs/duplicate

- **Seen:** 42 times in 2 of 10 runs
- **Under:** partition; disk-full
- **Triage:** documented behaviour. The worker died, or was cut off, between finishing the job and marking it as done.
- **Why it is not a violation:** documented: "A job may run more than once if a worker loses its database connection while running it." (adapters/echo/README.md)

Example, from run `echo-261223044902-3o5m` (seed 42): job-441 completed 2 times, on worker-2, worker-3.

```text
   11.811 s  [fault] partition on worker-1, worker-3
   43.617 s  [fault] partition on worker-1, worker-3 is over
   44.099 s  enqueue job-441 sent
   44.104 s  enqueue job-441 acknowledged
   45.506 s  worker-2 starts job-441 attempt 1
   45.507 s  [fault] partition on worker-2, worker-3
   45.669 s  worker-2 completes job-441 attempt 1
   78.125 s  [fault] partition on worker-2, worker-3 is over
   99.160 s  worker-3 starts job-441 attempt 1
   99.322 s  worker-3 completes job-441 attempt 1
```

### retry_bound/too-many-attempts

- **Seen:** 10 times in 2 of 10 runs
- **Under:** partition; disk-full
- **Triage:** documented behaviour. The worker could not record the failed attempt, so another one repeated it under the same number.
- **Why it is not a violation:** documented: "A job may run more than once if a worker loses its database connection while running it." (adapters/echo/README.md)

Example, from run `echo-261223044902-3o5m` (seed 42): job-449 was attempted 5 times with a maximum of 4.

```text
   11.811 s  [fault] partition on worker-1, worker-3
   43.617 s  [fault] partition on worker-1, worker-3 is over
   44.901 s  enqueue job-449 sent
   44.904 s  enqueue job-449 acknowledged
   44.954 s  worker-1 starts job-449 attempt 1
   45.141 s  worker-1 fails job-449 attempt 1
   45.144 s  worker-1 starts job-449 attempt 2
   45.329 s  worker-1 fails job-449 attempt 2
   45.341 s  worker-3 starts job-449 attempt 3
   45.507 s  [fault] partition on worker-2, worker-3
   45.529 s  worker-3 fails job-449 attempt 3
   70.749 s  worker-1 starts job-449 attempt 3
   70.936 s  worker-1 fails job-449 attempt 3
   70.938 s  worker-1 starts job-449 attempt 4
   71.123 s  worker-1 fails job-449 attempt 4
```

### step_not_rerun/late-start

- **Seen:** 8 times in 1 of 10 runs
- **Under:** kill + partition
- **Triage:** documented behaviour. The same thing again, on a worker that had been cut off before.
- **Why it is not a violation:** the worker had been cut off and may have received the step before the engine moved on

Example, from run `echo-261223045819-lhjr` (seed 42): wf-62/1 started again on worker-3 27710 ms after wf-62/2 had started.

```text
   31.005 s  worker-2 starts wf-62/1 attempt 1
   31.238 s  [fault] partition on worker-1, worker-2
   31.297 s  worker-2 completes wf-62/1 attempt 1
   31.298 s  worker-2 starts wf-62/2 attempt 1
   31.591 s  worker-2 completes wf-62/2 attempt 1
   46.345 s  [fault] partition on worker-1, worker-2 is over
   48.194 s  [fault] partition on worker-1, worker-3
   55.025 s  [fault] partition on worker-1, worker-3 is over
   59.008 s  worker-3 starts wf-62/1 attempt 1
   59.097 s  [fault] partition on worker-3
   59.301 s  worker-3 completes wf-62/1 attempt 1
   78.456 s  [fault] partition on worker-3 is over
   86.943 s  worker-3 starts wf-62/1 attempt 1
   87.236 s  worker-3 completes wf-62/1 attempt 1
```

### step_not_rerun/rerun

- **Seen:** 8 times in 1 of 10 runs
- **Under:** kill + partition
- **Triage:** documented behaviour. The same thing, seen from the step's side: it runs again although the workflow had moved on.
- **Why it is not a violation:** documented: "A workflow is one job. If it is interrupted, all of its steps run again, also those that were finished." (adapters/echo/README.md)

Example, from run `echo-261223045819-lhjr` (seed 42): wf-117/1 started again on worker-2 27185 ms after wf-117/2 had started.

```text
   58.527 s  worker-3 starts wf-117/1 attempt 1
   58.704 s  worker-3 completes wf-117/1 attempt 1
   58.705 s  worker-3 starts wf-117/2 attempt 1
   58.882 s  worker-3 completes wf-117/2 attempt 1
   59.097 s  [fault] partition on worker-3
   78.456 s  [fault] partition on worker-3 is over
   85.889 s  worker-2 starts wf-117/1 attempt 1
   86.066 s  worker-2 completes wf-117/1 attempt 1
```

### activity_runs/duplicate

- **Seen:** 15 times in 1 of 10 runs
- **Under:** kill + partition
- **Triage:** documented behaviour. Echo runs a workflow as one job and does not remember single steps. After an interruption it starts from the first step.
- **Why it is not a violation:** documented: "A workflow is one job. If it is interrupted, all of its steps run again, also those that were finished." (adapters/echo/README.md)

Example, from run `echo-261223045819-lhjr` (seed 42): wf-62/1 completed 3 times, on worker-2, worker-3.

```text
   31.005 s  worker-2 starts wf-62/1 attempt 1
   31.238 s  [fault] partition on worker-1, worker-2
   31.297 s  worker-2 completes wf-62/1 attempt 1
   46.345 s  [fault] partition on worker-1, worker-2 is over
   48.194 s  [fault] partition on worker-1, worker-3
   55.025 s  [fault] partition on worker-1, worker-3 is over
   59.008 s  worker-3 starts wf-62/1 attempt 1
   59.097 s  [fault] partition on worker-3
   59.301 s  worker-3 completes wf-62/1 attempt 1
   78.456 s  [fault] partition on worker-3 is over
   86.943 s  worker-3 starts wf-62/1 attempt 1
   87.236 s  worker-3 completes wf-62/1 attempt 1
```

## Recommendations for operators

None yet.

## Reproduce

Check out Faultline at `a9a5d299ca26` and repeat any run with its own workload and faults:

```bash
pnpm faultline repro <run>
```

A seed fixes the workload and the fault schedule, but not every interleaving, so timings differ between runs.
