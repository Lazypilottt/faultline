import hashlib
import json
import os
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import psycopg

from .env import mono_us, node, record, required

_local = threading.local()


class PlannedFailure(Exception):
    """Raised by a job that fails on purpose."""

    def __init__(self, id: str, attempt: int):
        super().__init__(f"planned failure of {id} on attempt {attempt}")


def _execute(query: str, params: tuple[Any, ...]) -> None:
    # One connection per thread and process, opened again if it was lost.
    for last_try in (False, True):
        connection = getattr(_local, "connection", None)
        if connection is None or connection.closed or _local.pid != os.getpid():
            connection = psycopg.connect(required("FAULTLINE_WITNESS_URL"), autocommit=True)
            _local.connection, _local.pid = connection, os.getpid()
        try:
            connection.execute(query, params)
            return
        except psycopg.OperationalError:
            connection.close()
            if last_try:
                raise


@contextmanager
def effect(id: str, kind: str, attempt: int, payload: Any) -> Iterator[None]:
    """Record the body as a side effect in the witness database.

    The start row is committed before the body runs and the finish row before
    the system hears that the job is done, so the recorded interval contains
    the real one.
    """
    effect_id = uuid.uuid4()
    digest = hashlib.sha256(json.dumps(payload).encode()).hexdigest()[:16]
    _execute(
        "insert into effects (effect_id, job_or_step_id, kind, worker, attempt, payload_hash, mono_start)"
        " values (%s, %s, %s, %s, %s, %s, %s) on conflict do nothing",
        (effect_id, id, kind, node(), attempt, digest, mono_us()),
    )

    def finish(outcome: str) -> None:
        _execute(
            "update effects set finished_at = clock_timestamp(), mono_end = %s, outcome = %s"
            " where effect_id = %s",
            (mono_us(), outcome, effect_id),
        )

    try:
        yield
    except Exception:
        finish("error")
        raise
    finish("ok")


def run_job(job: dict[str, Any], attempt: int) -> None:
    """The body of every job in the jobs workload. Call it from the system's own handler."""
    id = job["id"]
    record("start", "ok", id, attempt=attempt)
    try:
        with effect(id, "job", attempt, job):
            time.sleep(job["durationMs"] / 1000)
            if attempt <= job["failFirst"]:
                raise PlannedFailure(id, attempt)
    except Exception as error:
        planned = isinstance(error, PlannedFailure)
        record("fail", "ok", id, {"planned": planned, "error": str(error)}, attempt)
        raise
    record("complete", "ok", id, attempt=attempt)
