import json
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from faultline_kit import ControlAdapter, Rejected, control, env, record, run_job, work


@pytest.fixture(autouse=True)
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("FAULTLINE_EVENTS_DIR", str(tmp_path))
    monkeypatch.setenv("FAULTLINE_NODE", "worker-1")
    monkeypatch.setattr(env, "_fd", None)
    return tmp_path / "worker-1.jsonl"


def lines(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text().splitlines()]


def test_events_are_appended_after_a_torn_line(events: Path) -> None:
    events.write_text('{"op":"sta')
    record("start", "ok", "job-1", attempt=2)
    torn, line = events.read_text().splitlines()
    assert torn == '{"op":"sta'
    event = json.loads(line)
    assert {
        "op": "start",
        "phase": "ok",
        "id": "job-1",
        "attempt": 2,
        "node": "worker-1",
    }.items() <= event.items()
    assert event["mono"] > 0 and event["wall"] > 0


def test_events_from_many_threads_do_not_mix(events: Path) -> None:
    threads = [
        threading.Thread(target=lambda n=n: [record("start", "ok", f"{n}-{i}") for i in range(200)])
        for n in range(8)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len({e["id"] for e in lines(events)}) == 1600


@pytest.fixture
def effects(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    seen: list[str] = []
    monkeypatch.setattr(
        work, "_execute", lambda query, params: seen.append(f"{query.split()[0]} {params[1]}")
    )
    return seen


def job(**more: Any) -> dict[str, Any]:
    return {"id": "job-1", "durationMs": 1, "maxAttempts": 2, "failFirst": 0, **more}


def test_a_job_is_recorded_around_its_effect(events: Path, effects: list[str]) -> None:
    run_job(job(), 1)
    assert [e["op"] for e in lines(events)] == ["start", "complete"]
    assert effects == ["insert job-1", "update ok"]


def test_a_planned_failure_is_recorded_and_raised(events: Path, effects: list[str]) -> None:
    with pytest.raises(work.PlannedFailure):
        run_job(job(failFirst=1), 1)
    assert [(e["op"], e.get("data", {}).get("planned")) for e in lines(events)] == [
        ("start", None),
        ("fail", True),
    ]
    assert effects == ["insert job-1", "update error"]
    run_job(job(failFirst=1), 2)
    assert effects[-1] == "update ok"


class Fake(ControlAdapter):
    def __init__(self) -> None:
        self.states: dict[str, str] = {}

    def describe(self) -> dict[str, Any]:
        return {"system": "fake", "version": "1", "workloads": ["jobs"], "options": [], "config": {}}

    def setup(self, workload: dict[str, Any]) -> None:
        pass

    def enqueue(self, job: dict[str, Any]) -> dict[str, Any]:
        if job["id"] == "rejected":
            raise Rejected("no")
        self.states[job["id"]] = "pending"
        if job["id"] == "unclear":
            raise ConnectionError("gone")
        return {"systemId": job["id"]}

    def final_states(self, items: list[dict[str, Any]]) -> dict[str, str]:
        return {i["id"]: self.states[i["id"]] for i in items}


@contextmanager
def serving(adapter: ControlAdapter) -> Iterator[Any]:
    server = control.make_server(adapter, ("127.0.0.1", 0))
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def call(operation: str, body: Any = None) -> Any:
        url = f"http://127.0.0.1:{server.server_address[1]}/{operation}"
        request = urllib.request.Request(url, json.dumps(body or {}).encode(), method="POST")
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.load(response)

    try:
        yield call
    finally:
        server.shutdown()
        server.server_close()


def test_the_control_protocol(events: Path) -> None:
    fake = Fake()
    with serving(fake) as call:
        assert call("capabilities")["protocolVersion"] == 1
        with pytest.raises(urllib.error.HTTPError):
            call("setup", {"workload": {"kind": "workflows"}})
        jobs = [job(id=id) for id in ("fine", "rejected", "unclear")]
        call("setup", {"workload": {"kind": "jobs", "ratePerSec": 100, "jobs": jobs}})
        call("start_workload")
        deadline = time.monotonic() + 5
        while sum(e["op"] == "enqueue" for e in lines(events) if events.exists()) < 6:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        # A rejected job is not waited for. One with an unclear outcome is.
        assert call("stop_workload", {"final": False}) == {"outstanding": 2}
        fake.states = {"fine": "completed", "unclear": "failed"}
        assert call("stop_workload", {"final": True}) == {"outstanding": 0}

    outcomes = {e["id"]: e["phase"] for e in lines(events) if e["op"] == "enqueue" and e["phase"] != "invoke"}
    assert outcomes == {"fine": "ok", "rejected": "fail", "unclear": "info"}
    finals = {e["id"]: e["data"]["state"] for e in lines(events) if e["op"] == "final"}
    assert finals == {"fine": "completed", "unclear": "failed"}
