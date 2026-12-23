import json
import os
import threading
import time
from typing import Any

_fd: int | None = None
_pid: int | None = None
_lock = threading.Lock()


def required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is not set. Adapters are meant to be started by faultline.")
    return value


def node() -> str:
    return required("FAULTLINE_NODE")


def mono_us() -> int:
    return time.monotonic_ns() // 1000


def _open() -> int:
    path = f"{required('FAULTLINE_EVENTS_DIR')}/{node()}.jsonl"
    fd = os.open(path, os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o666)
    os.chmod(path, 0o666)
    # A process killed mid-write leaves a torn last line. Start on a fresh one.
    size = os.fstat(fd).st_size
    if size > 0 and os.pread(fd, 1, size - 1) != b"\n":
        os.write(fd, b"\n")
    return fd


def record(
    op: str, phase: str, id: str, data: dict[str, Any] | None = None, attempt: int | None = None
) -> None:
    """Append one event to this node's history file.

    Each event is a single write to a file opened for appending, so events from
    several processes do not mix and one that was recorded survives a SIGKILL.
    """
    global _fd, _pid
    event: dict[str, Any] = {"op": op, "phase": phase, "id": id}
    if attempt is not None:
        event["attempt"] = attempt
    if data is not None:
        event["data"] = data
    with _lock:
        if _fd is None or _pid != os.getpid():
            _fd, _pid = _open(), os.getpid()
        event |= {"node": node(), "wall": int(time.time() * 1000), "mono": mono_us()}
        os.write(_fd, (json.dumps(event, separators=(",", ":")) + "\n").encode())
