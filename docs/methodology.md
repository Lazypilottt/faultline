# Methodology

## Faults

The nemesis works through a schedule that is generated from the seed and written to `faults.jsonl` before the run starts. What really happened, and when, is recorded in the history.

| Fault              | What it does                                                                                             | How it is undone                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `kill`             | SIGKILL to every process in the container                                                                | The container is started again                                       |
| `pause`            | SIGSTOP to every process in the container                                                                | SIGCONT                                                              |
| `partition`        | iptables rules inside the chosen workers drop all packets to and from other nodes                        | The rules are flushed                                                |
| `restart-db`       | A clean shutdown of the system's database                                                                | It is started again and becomes ready                                |
| `clock-skew`       | libfaketime moves the wall clock of one container, or makes it run fast                                  | The clock is right again                                             |
| `latency`          | A proxy delays traffic between the workers and the server or database, with jitter and limited bandwidth | The delay is removed                                                 |
| `drop-connections` | The same proxy closes all open connections and refuses new ones                                          | It accepts connections again                                         |
| `disk-full`        | A file fills the small disk that holds the database's data                                               | The file is deleted, and the database is started again if it gave up |
| `failover`         | The PostgreSQL primary is killed and its synchronous standby is promoted. The proxy sends clients there  | The old primary comes back as the new standby                        |

- **Aim and length** are set per fault, for example `kill:db` or `pause@35s-45s`.
- Faults on different nodes may overlap. Faults on the same node never do.
- Every run ends with a full heal. The system then gets time to finish its work before anything is judged.
- **A database or server that goes down keeps its container, its name and its address.** Only its process ends, so clients see refused connections, as they would from a machine that is still there. Stopping the container would also remove its name from Docker's DNS, and some clients treat an unknown name as a fatal mistake.
- `kill:db` is a crash of the database process, not a power failure: data already handed to the operating system survives.

- **Clock skew** affects wall clocks only. The monotonic clock stays true, as it does on a real machine whose time is corrected.
- The proxy, the small disk and the standby are added to the cluster only when the chosen faults need them. A run without them uses the system's plain setup.

### What the nemesis cannot touch

- It finds containers only by the current run's label and checks the label and role again right before each action.
- It refuses the witness, the control node, privileged containers, and containers that share a PID or network namespace.
- Cluster definitions with host namespaces, extra capabilities, public ports or bind mounts outside the run folder are rejected before anything starts.
- It refuses to use a Docker daemon that is not on a local socket.

## Workloads

Workloads are generated from the seed. An adapter runs them through the system's own SDK.

- **jobs:** independent jobs at a fixed rate, with a mix of delays, priorities, deliberate failures with retries, deduplication keys and a concurrency limit. Only options the system supports natively are used.
- **workflows:** workflows of several steps. Some are started twice with the same ID.
- **agents:** workflows in which each run plays an AI agent. It asks an LLM for a plan, looks up an order, charges a customer and has the LLM write a confirmation. The LLM and the payments API are mocks that record every request with its price. No fault reaches them, because they stand for the outside world.

Agent runs come in two styles. In the **naive** one the whole agent is a single step, and the charge has no idempotency key. In the **recommended** one every action is a step of its own and the charge carries a key, as the engine's documentation advises. The advice is quoted in the guarantee files. Both styles run under the same seed, and so under the same faults.

Requests are sent on schedule whether or not earlier ones have been answered, so a slow system does not slow the load down.

### What is recorded

- **The history** (`history.jsonl`) holds requests and what the workers saw. A request ends as `ok` (it happened), `fail` (it did not) or `info` (nobody knows, for example after a timeout).
- **The ledger** (`ledger.jsonl`) holds the side effects. Workers write them straight to the witness, a separate PostgreSQL server that is never faulted. The start is committed before the work begins, and the end before the system hears the job is done.

Workers append history events to a file on a shared volume. They do not send them to the controller over HTTP, for two reasons: a synchronous append survives a SIGKILL that comes a moment later, and it keeps working while the worker is partitioned.

### Clocks

Events are ordered by `CLOCK_MONOTONIC`, which all containers on one host share and which clock faults do not change. The ledger also carries the witness database's own time.

### Trusting an adapter

`faultline conformance --system <name>` runs each workload without faults. Everything must then happen exactly as requested, including attempt numbers and delays. An adapter that fails this check is not used.

## Properties

Each property has one checker: a pure function over the history and the ledger.

| Property               | What counts as an anomaly                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `no_lost_work`         | An acknowledged job never completed, and the system does not report it as failed                                                 |
| `at_most_n_runs`       | A job completed more than _n_ times. Deliberately failed attempts and executions cut off by a crash do not count as completions  |
| `concurrency_limit`    | More jobs ran at one moment than the limit allows                                                                                |
| `retry_bound`          | A job was attempted more often than its maximum plus whatever the documentation allows                                           |
| `no_early_start`       | A delayed job started more than 100 ms before its delay was over                                                                 |
| `dedup_key_suppresses` | Two jobs with one key both ran, although the second was requested and answered while the first was accepted and still unfinished |
| `workflow_completes`   | An acknowledged workflow never ran all of its steps to the end                                                                   |
| `step_not_rerun`       | A step ran again although the workflow had moved past it, which means that its result had been stored                            |
| `activity_runs`        | A step completed more than _n_ times                                                                                             |
| `workflow_dedup`       | Starting a workflow twice with one ID led to two executions                                                                      |
| `llm_calls_once`       | An agent run paid for the same LLM call more than once                                                                           |
| `charged_once`         | An agent run charged its customer more than once                                                                                 |

When the evidence leaves room for doubt, the checkers stay silent:

- A request without a clear answer (`info`) is never counted as lost.
- An execution that never finished has no known end, so it is left out of the concurrency count.
- Work still pending when the run ends is reported as `unfinished`. That is a measurement, not a violation.
- A step that starts late on a worker that had been paused or cut off is reported as `late-start`. The worker may have been given the step before the engine moved on.

### Violations and measurements

An anomaly is a **violation** only if it breaks a claim in `guarantees/<system>.yaml` that applies to the run: right version, right options, and no fault the claim excludes. Everything else is a **measurement**, reported together with the documentation that allows it.

### Checking the checkers

- Property tests run every checker on 10,000 generated correct histories, where it must stay silent, and on 10,000 with planted anomalies, where it must find exactly those.
- Two deliberately broken queues in `controls/` must be caught in real clusters. `pnpm faultline controls` runs them.

## From a finding to a reproducer

`faultline shrink` reruns a failing run with fewer and fewer of its faults (delta debugging), then with fewer targets and shorter durations, and keeps the smallest schedule that still shows the same finding. `faultline repro` repeats a run and reports how often the finding comes back.

A run also records how much the host's processor, memory and disk were under pressure. Timings from an overloaded host say more about the host than about the system, so such runs carry a warning.

## CI mode

`faultline ci` runs a team's own images and knows nothing about guarantees. It checks what the team expects of its own code: every accepted job ends as completed, and each named effect is made at least and at most so many times. See [CI mode](ci-mode.md).

## Triage categories

Every anomaly is triaged into exactly one of these:

| Category             | Meaning                                                              |
| -------------------- | -------------------------------------------------------------------- |
| Harness bug          | Faultline caused or misread it. This is the default until ruled out. |
| Documented behaviour | The system's documentation allows it.                                |
| Misconfiguration     | The setup differs from what the documentation recommends.            |
| Suspected violation  | It contradicts a documented claim. Handled privately first.          |

A violation that has not been triaged is treated as suspected, and kept out of every report.

## Publication

`faultline report` writes a draft that git ignores. A system appears on the public site only after its maintainers have had the draft, and someone has run `faultline publish` and committed the result. The site is built from what is committed and from nothing else.

| On the site      | Meaning                                                                            |
| ---------------- | ---------------------------------------------------------------------------------- |
| held             | At least one run was about a documented claim, and none broke it                   |
| measured         | No claim covers it. The number says how often it did not hold                      |
| under disclosure | A possible violation is being discussed with the maintainers. No details are given |
| in review        | The report has not been published yet                                              |

"Held" does not mean proven. It means that these runs did not find a counterexample.

## Limits

- All nodes share one host and one kernel. There is no power loss, no failing disk and no real network between data centres.
- Partitions can only cut off workers, because database images have no iptables.
- Clusters are small, and the load is light. Bugs that need many nodes or a lot of data will not show up.
- One version and one configuration of each system is tested.
- Checkers find only what they look for.

## Determinism limits

A seed reproduces the fault schedule and the workload. It does not reproduce every interleaving, because real systems, the kernel scheduler and the network are not deterministic. Every anomaly is therefore reported with a reproduction rate.
