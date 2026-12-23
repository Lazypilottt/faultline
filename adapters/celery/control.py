import json
import time
import urllib.request
from importlib.metadata import version
from typing import Any

from app import CONCURRENCY, QUEUE, SETTINGS, app, job
from faultline_kit import ControlAdapter, serve_control

BROKER_API = "http://broker:15672/api/queues?disable_stats=true&enable_queue_totals=true"


def messages_left() -> int:
    """Messages in all queues, waiting or held by a worker, asked from the queues themselves."""
    passwords = urllib.request.HTTPPasswordMgrWithDefaultRealm()
    passwords.add_password(None, BROKER_API, "guest", "guest")
    opener = urllib.request.build_opener(urllib.request.HTTPBasicAuthHandler(passwords))
    with opener.open(BROKER_API, timeout=10) as response:
        queues = json.load(response)
    # Without a number, the queue is not up yet, and so might hold anything.
    return sum(q.get("messages", 1) for q in queues if q["name"] == QUEUE) if queues else 1


class CeleryControl(ControlAdapter):
    def describe(self) -> dict[str, Any]:
        return {
            "system": "celery",
            "version": version("celery"),
            "workloads": ["jobs"],
            "options": ["delay", "retries"],
            "config": {**SETTINGS, "concurrency": CONCURRENCY, "broker": "RabbitMQ 4", "results": "Redis 7"},
        }

    def setup(self, workload: dict[str, Any]) -> None:
        with app.connection_for_write() as connection:
            connection.ensure_connection(max_retries=30, interval_step=0.5, interval_max=2)

    def enqueue(self, spec: dict[str, Any]) -> dict[str, Any]:
        delay = {"countdown": spec["delayMs"] / 1000} if spec.get("delayMs") else {}
        result = job.apply_async((spec,), task_id=spec["id"], retry=False, **delay)
        return {"systemId": result.id}

    def final_states(self, items: list[dict[str, Any]]) -> dict[str, str]:
        # A task stores its result before it is acknowledged, and a retry is sent
        # before the failed attempt is. So if there are no messages now, every task
        # that will ever have a result has it already.
        nothing_left = messages_left() == 0
        states = {}
        for item in items:
            state = app.AsyncResult(item["id"]).state
            if state == "SUCCESS":
                states[item["id"]] = "completed"
            elif state in ("FAILURE", "REVOKED"):
                states[item["id"]] = "failed"
            else:
                states[item["id"]] = "missing" if nothing_left else "pending"
        return states


for _ in range(60):
    try:
        messages_left()
        break
    except OSError:
        time.sleep(1)
serve_control(CeleryControl())
