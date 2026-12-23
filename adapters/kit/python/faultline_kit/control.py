import json
import threading
import time
import traceback
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .env import mono_us, record

PROTOCOL_VERSION = 1
REQUEST_TIMEOUT_S = 15


class Rejected(Exception):
    """Raise this when a request definitely did not take effect. Any other error means "unknown"."""


class ControlAdapter:
    """Implement this for one system and pass it to `serve_control`. Methods run in several threads."""

    def describe(self) -> dict[str, Any]:
        """system, version, workloads, options and config."""
        raise NotImplementedError

    def setup(self, workload: dict[str, Any]) -> None:
        raise NotImplementedError

    def enqueue(self, job: dict[str, Any]) -> dict[str, Any]:
        """Return `deduplicated` and `systemId` if the system reports them."""
        raise NotImplementedError

    def final_states(self, items: list[dict[str, Any]]) -> dict[str, str]:
        """completed, failed, pending or missing for each item. Omitted items count as unknown."""
        raise NotImplementedError

    def teardown(self) -> None:
        pass


class _Control:
    def __init__(self, adapter: ControlAdapter):
        self.adapter = adapter
        self.workload: dict[str, Any] | None = None
        self.stopping = threading.Event()
        self.lock = threading.Lock()
        self.in_flight = 0
        self.sent: dict[str, dict[str, Any]] = {}
        self.settled: dict[str, str] = {}
        self.pool = ThreadPoolExecutor(max_workers=64)

    def capabilities(self, _: Any) -> Any:
        clock = {"mono": mono_us(), "wall": int(time.time() * 1000)}
        return {**self.adapter.describe(), "protocolVersion": PROTOCOL_VERSION, "clock": clock}

    def setup(self, body: Any) -> Any:
        workload = body["workload"]
        if workload["kind"] != "jobs":
            raise ValueError(f"this adapter does not run the {workload['kind']} workload")
        self.adapter.setup(workload)
        self.workload = workload
        return {"ok": True}

    def start_workload(self, _: Any) -> Any:
        if self.workload is None:
            raise ValueError("call setup first")
        data: dict[str, Any] = {"kind": self.workload["kind"]}
        if self.workload.get("concurrencyLimit") is not None:
            data["concurrencyLimit"] = self.workload["concurrencyLimit"]
        record("marker", "ok", "workload", data)
        threading.Thread(target=self._produce, args=(self.workload,), daemon=True).start()
        return {"ok": True}

    def _produce(self, workload: dict[str, Any]) -> None:
        began = time.monotonic()
        for i, job in enumerate(workload["jobs"]):
            wait = began + i / workload["ratePerSec"] - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            if self.stopping.is_set():
                return
            with self.lock:
                self.in_flight += 1
            threading.Thread(target=self._request, args=(job,), daemon=True).start()

    def _request(self, job: dict[str, Any]) -> None:
        id = job["id"]
        record("enqueue", "invoke", id, {"spec": job})
        try:
            sending: Future[dict[str, Any]] = self.pool.submit(self.adapter.enqueue, job)
            accepted = sending.result(REQUEST_TIMEOUT_S)
            with self.lock:
                self.sent[id] = job
            record("enqueue", "ok", id, accepted)
        except Rejected as error:
            record("enqueue", "fail", id, {"error": str(error)})
        except Exception as error:
            text = f"no answer in {REQUEST_TIMEOUT_S} s" if isinstance(error, FutureTimeout) else repr(error)
            with self.lock:
                self.sent[id] = job
            record("enqueue", "info", id, {"error": text})
        finally:
            with self.lock:
                self.in_flight -= 1

    def _states(self, batch: int, all_of_them: bool) -> dict[str, str]:
        with self.lock:
            unsettled = [job for id, job in self.sent.items() if id not in self.settled]
        found = dict(self.settled)
        for i in range(0, len(unsettled), batch):
            for id, state in self.adapter.final_states(unsettled[i : i + batch]).items():
                found[id] = state
                if state in ("completed", "failed"):
                    self.settled[id] = state
            if not all_of_them and "pending" in found.values():
                break
        return found

    def stop_workload(self, body: Any) -> Any:
        final = body["final"]
        self.stopping.set()
        # While draining, the first few unfinished items are answer enough.
        found = self._states(1000, True) if final else self._states(50, False)
        with self.lock:
            ids, outstanding = list(self.sent), self.in_flight
        for id in ids:
            state = found.get(id, "unknown")
            outstanding += state == "pending"
            if final:
                record("final", "ok", id, {"state": state})
        return {"outstanding": outstanding}

    def teardown(self, _: Any) -> Any:
        self.stopping.set()
        self.adapter.teardown()
        return {"ok": True}


def make_server(adapter: ControlAdapter, address: tuple[str, int]) -> ThreadingHTTPServer:
    control = _Control(adapter)
    operations = {
        "/capabilities": control.capabilities,
        "/setup": control.setup,
        "/start_workload": control.start_workload,
        "/stop_workload": control.stop_workload,
        "/teardown": control.teardown,
    }

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            operation = operations.get(self.path)
            if operation is None:
                return self.reply(404, {"error": f"unknown operation {self.path}"})
            try:
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                self.reply(200, operation(json.loads(raw) if raw else {}))
            except Exception as error:
                traceback.print_exc()
                self.reply(500, {"error": repr(error)})

        def reply(self, status: int, value: Any) -> None:
            body = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: Any) -> None:
            pass

    return ThreadingHTTPServer(address, Handler)


def serve_control(adapter: ControlAdapter) -> None:
    """Serve the control protocol. Handles pacing, history and draining for the adapter."""
    server = make_server(adapter, ("0.0.0.0", 8080))
    print("control endpoint ready", flush=True)
    server.serve_forever()
