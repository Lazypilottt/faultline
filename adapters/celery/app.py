import os
from typing import Any

from celery import Celery, Task

from faultline_kit import run_job

BROKER_URL = os.environ["BROKER_URL"]
RESULT_URL = os.environ["RESULT_URL"]
QUEUE = "celery"

# What the docs advise for idempotent tasks that must survive a crashed worker.
SETTINGS = {
    "task_acks_late": True,
    "task_reject_on_worker_lost": True,
    "worker_prefetch_multiplier": 1,
    "broker_transport_options": {"confirm_publish": True},
}
CONCURRENCY = 4

app = Celery("faultline", broker=BROKER_URL, backend=RESULT_URL)
app.conf.update(
    SETTINGS,
    broker_connection_retry_on_startup=True,
    broker_connection_max_retries=None,
    worker_concurrency=CONCURRENCY,
    worker_send_task_events=False,
)


@app.task(bind=True, name="job")  # type: ignore[untyped-decorator]  # Celery has no types.
def job(self: Task, spec: dict[str, Any]) -> None:
    try:
        run_job(spec, self.request.retries + 1)
    except Exception as error:
        raise self.retry(exc=error, countdown=0, max_retries=spec["maxAttempts"] - 1) from error
