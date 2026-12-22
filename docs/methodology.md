# Methodology

## Faults

_To be written with the nemesis._

## Workloads

_To be written with the adapter protocol._

## Properties

_To be written with the checkers._

## Triage categories

Every anomaly is triaged into exactly one of these:

| Category             | Meaning                                                              |
| -------------------- | -------------------------------------------------------------------- |
| Harness bug          | Faultline caused or misread it. This is the default until ruled out. |
| Documented behaviour | The system's documentation allows it.                                |
| Misconfiguration     | The setup differs from what the documentation recommends.            |
| Suspected violation  | It contradicts a documented claim. Handled privately first.          |

## Determinism limits

A seed reproduces the fault schedule and the workload. It does not reproduce every interleaving, because real systems, the kernel scheduler and the network are not deterministic. Every anomaly is therefore reported with a reproduction rate.
