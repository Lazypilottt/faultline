# Echo

Echo is Faultline's own reference queue. It is small enough to check by reading, and exists to exercise the harness: if a run against Echo reports a violation, suspect the harness first.

A job is a row in PostgreSQL. A worker takes it with `FOR UPDATE SKIP LOCKED`, runs it inside that transaction, and marks it done in the same transaction.

## Guarantees

- An enqueued job is run to completion at least once, or is marked failed after its last allowed attempt.
- A job may run more than once if a worker loses its database connection while running it.
- A workflow is one job. If it is interrupted, all of its steps run again, also those that were finished.
- Two pending jobs never share a deduplication key.
- A delayed job does not start before its scheduled time.
