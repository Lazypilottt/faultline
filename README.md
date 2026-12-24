# Faultline

What happens to your jobs when a worker dies halfway? Faultline finds out. It runs a job queue or workflow engine in a small Docker cluster, breaks things on purpose, records everything that happens, and checks it against what the system's own documentation promises. The idea comes from [Jepsen](https://jepsen.io).

[![Screen recording: from the results grid to one lost job in the timeline viewer](docs/images/demo.gif)](docs/images/demo.mp4)

_From the results to a single lost job. The queue has a planted bug: it marks job-127 as done before running it. Then its worker is killed, and the job is gone. ([MP4](docs/images/demo.mp4), 21 seconds)_

> **Status:** v1.0. Nine systems have been through short runs. **No report about any of them has been published yet**: the maintainers see it first. Until then their cells say "in review".

## See it work

One command starts the queue, breaks things eight times and finds 15 lost jobs. A second one finds out which of the eight faults it takes: a single killed worker.

[![Terminal recording: a run finds 15 lost jobs, and shrink reduces 8 faults to 1](docs/images/terminal.gif)](docs/images/terminal.mp4)

_A real recording, with the waiting sped up. ([MP4](docs/images/terminal.mp4), 26 seconds)_

| The whole run                                                                                                                             | The report                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| ![Timeline of a whole run: three workers, their jobs in blue, and six kills in red](docs/images/run.png)                                  | ![Part of a report: how often jobs were lost, why, and what happened to one of them](docs/images/report.png) |
| **One lost job**                                                                                                                          | **The results**                                                                                              |
| ![A run in the timeline viewer: a worker is killed just after it took a job, and nobody ever finishes that job](docs/images/timeline.png) | ![The results grid: one row per system, one column per property](docs/images/results.png)                    |

## Quick start

You need Linux (or WSL2) with Docker and Compose, Node.js 22 or later, and pnpm.

```bash
pnpm install
```

Run BullMQ for a minute while killing its workers and cutting them off:

```bash
pnpm faultline run --system bullmq --faults kill,partition --duration 1m --seed 42
```

Check that the lab still catches two queues that are broken on purpose:

```bash
pnpm faultline controls --seeds 2
```

Each run is saved in `runs/<run id>/`. To look at one, start the site, choose **Timeline** and drop the run's files there:

```bash
pnpm site:dev
```

When a run finds something, reduce it to the faults that matter and see how reliably it comes back:

```bash
pnpm faultline shrink <run id>
```

```bash
pnpm faultline repro runs/<run id>/reproducer.json --times 10
```

All commands are listed by `pnpm faultline --help`. Behind a proxy that inspects TLS, set `HTTPS_PROXY` and point `FAULTLINE_BUILD_CA` at its CA bundle before the first run.

## Test your own workers

`faultline ci` does the same to your code. Give it a Docker image and say what you expect:

```yaml
name: orders
services:
  redis: { template: redis }
worker:
  image: my-app
  environment: { REDIS_HOST: redis, PAYMENTS_URL: 'http://recorder:8090/charge' }
producer:
  image: my-app
  command: node producer.js
expect:
  effects:
    charge: { atLeast: 1, atMost: 1 }
```

It takes about two minutes, also as a GitHub Action, and tells you what went wrong:

```text
❌ no job makes "charge" more than once: broken by 11 jobs
  job-87 "charge" was made twice: 17.5 s by worker-2, 28.3 s by worker-1 (worker-2 got a kill at 18.0 s)
```

See [CI mode](docs/ci-mode.md) and the two [examples](examples).

## How it works

1. **Cluster.** Each run starts a fresh cluster: the system under test, several workers, and a separate _witness_ database that is never faulted.
2. **Workload.** Jobs, workflows or AI agent runs are started at a fixed rate. Every side effect is written to the witness.
3. **Faults.** The nemesis kills and pauses processes, cuts and slows networks, skews clocks, fills disks and fails databases over, on a schedule generated from a seed.
4. **Check.** Everything is healed, the system gets time to finish, and checkers compare what happened with the documented guarantees.

Faults only ever act inside containers that belong to the current run. Your machine's own network, clock and processes are never touched.

More in [the methodology](docs/methodology.md).

## Systems tested

| System                                               | Kind                                            | Workloads         |
| ---------------------------------------------------- | ----------------------------------------------- | ----------------- |
| [BullMQ](adapters/bullmq)                            | Job queue on Redis                              | jobs              |
| [Celery](adapters/celery)                            | Job queue in Python, on RabbitMQ                | jobs              |
| [Graphile Worker](adapters/graphile-worker)          | Job queue on PostgreSQL                         | jobs              |
| [pg-boss](adapters/pg-boss)                          | Job queue on PostgreSQL                         | jobs              |
| [DBOS](adapters/dbos)                                | Durable execution as a library, on PostgreSQL   | workflows, agents |
| [Hatchet](adapters/hatchet)                          | Durable execution on PostgreSQL and RabbitMQ    | workflows, agents |
| [Inngest](adapters/inngest)                          | Durable execution, self-hosted                  | workflows, agents |
| [Restate](adapters/restate)                          | Durable execution with a log of its own         | workflows, agents |
| [Temporal](adapters/temporal)                        | Durable execution on PostgreSQL                 | workflows, agents |
| [Echo](adapters/echo/README.md)                      | Our own reference queue                         | jobs, workflows   |
| [Ack-first queue, no-lock queue](controls/README.md) | Our own queues with planted bugs, always caught | jobs              |

To add another, follow [Adding a system](docs/adding-a-system.md).

## Limits

- "Held" means that no run broke the promise. It does not prove that none ever will.
- Everything runs on one host. There is no power loss, no failing disk, and no second data centre.
- Clusters are small, the load is light, and one version and configuration of each system is tested.
- A seed repeats the workload and the faults, but not every interleaving. That is why findings come with a reproduction rate.

## Fairness and disclosure

- Each system is judged only against its own documentation, quoted word for word with a link.
- Behaviour that the documentation allows is measured, not reported as a bug.
- Every finding counts as our own mistake until that has been ruled out.
- A suspected violation goes to the maintainers in private first, by default 90 days before anything is published. See [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[Apache-2.0](LICENSE)
