# CI mode

`faultline ci` runs your own workers under faults and checks what they did. It fails if a job was lost, or if
something happened more often than you allow. It takes about two minutes and needs only Docker.

You bring two things in Docker images:

1. **Your workers**, unchanged. Faults hit these.
2. **A small producer**, which starts jobs and says how they are doing. It speaks HTTP:

   | Request                             | Answer                    |
   | ----------------------------------- | ------------------------- |
   | `POST /start` `{"id": "job-7"}`     | any 2xx once it is queued |
   | `POST /status` `{"ids": ["job-7"]}` | `{"job-7": "completed"}`  |

   A state is `completed`, `failed`, `pending`, or `missing` for an ID that was never started. Answer 4xx if a job was definitely not queued.
   Any other error means "nobody knows", and then the job may run or not.

Where your workers would call an outside service, point them at Faultline's **recorder**. A request to
`http://recorder:8090/<effect>/<job id>`, with any method and body, is one effect of that job. Like a real
payments API, the recorder ignores a second request with the same `Idempotency-Key`.

[examples/bullmq](../examples/bullmq) and [examples/temporal](../examples/temporal) are complete: each is an
app of about a hundred lines with a config that passes, and one that fails because the app is broken on purpose.

## The config file

```yaml
name: welcome emails

services: # what your code needs
  redis: { template: redis } # or `postgres`, or any image of your own

worker:
  image: my-app
  command: node worker.js # default: the command of the image
  replicas: 3
  environment:
    REDIS_HOST: redis
    EMAIL_URL: http://recorder:8090/email

producer:
  image: my-app
  command: node producer.js
  port: 3000
  environment: { REDIS_HOST: redis }

faults: kill,pause # see below
intensity: 8 # faults per minute
duration: 1m # how long to start jobs
rate: 5 # jobs per second
seed: 1 # the same seed gives the same jobs and the same faults
effectDuration: 300ms # how long the recorder takes to answer
drainTimeout: 3m # how long the work may take after the last fault

expect:
  effects:
    email: { atLeast: 1, atMost: 1 } # without `atMost`, any number is fine
```

Everything has the default shown here, except `name`, `worker.image`, `producer.image` and `expect`. The
default for `faults` is `kill`.

A service of your own takes `image`, `command`, `environment`, `port`, `healthcheck` (a shell command),
`dependsOn`, and `role` (`server` or `db`, which is what faults can aim at). `${NAME}` in a command or an
environment is filled in from your shell, so secrets can stay out of the file.

## Faults

| Fault              | What happens                                       | Default target |
| ------------------ | -------------------------------------------------- | -------------- |
| `kill`             | SIGKILL, and back after 1 to 5 seconds             | `worker`       |
| `pause`            | every process stands still for 5 to 15 seconds     | `worker`       |
| `restart-db`       | a clean restart                                    | `db`           |
| `latency`          | slower connections between workers and the service | its `port`     |
| `drop-connections` | connections are cut and refused for a moment       | its `port`     |

`kill:server`, `kill:db` and `pause:db` aim at something else, and `kill@10s-20s` sets how long it lasts.
Images need a shell for `pause`.

## On GitHub

```yaml
jobs:
  faultline:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - run: docker build --tag my-app .
      - uses: Lazypilottt/faultline@v1.0.0
        with:
          config: faultline.ci.yaml
```

The result appears on the summary page of the workflow run. If it fails, the full history of the run is kept as
an artifact. The action sets up Node.js 22 for the steps that come after it.

## Reading a failure

> ❌ every accepted job makes "email" at least once: broken by 9 jobs
>
> - job-41 was accepted at 8.2 s and ended as completed, but "email" was never made

The queue thinks the job is done, and yet the email was never sent. Look for work that is acknowledged before it
is finished.

> ❌ no job makes "charge" more than once: broken by 4 jobs
>
> - job-12 "charge" was made twice: 2.6 s by worker-1, 14.1 s by worker-3 (worker-1 got a kill at 3.0 s)

The worker died in the middle, and another one did the job again. That is what queues and engines promise to do,
so the fix is in your code: send an idempotency key, or allow repeats with a higher `atMost`.

A seed repeats the jobs and the faults, but not every interleaving, so a rare problem may need a few seeds to
show up. Pass `--seed` (or `seed:` to the action) to try others.
