# Positive controls

These two queues are broken on purpose. Both claim that every job runs exactly once, and neither keeps that promise. If Faultline ever fails to catch one of them, its other results cannot be trusted either.

| Queue             | Planted bug                                         | Must be caught by                       |
| ----------------- | --------------------------------------------------- | --------------------------------------- |
| `ack-first-queue` | Marks a job as completed before running it          | `no_lost_work`, when workers are killed |
| `no-lock-queue`   | Reads the next job without locking its database row | `at_most_n_runs`, without any fault     |

Run them with:

```bash
pnpm faultline controls
```

Do not use either of them for real work.
