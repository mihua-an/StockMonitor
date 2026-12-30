"""The trade simulator's day check: one process, started by Health after the close, never inside an API.

    python -m service.trade_simulator.job

It looks at every recorded day the ledger does not answer for (days.py) and makes the ones that qualify. It works below
normal priority with three threads, and starts no further day inside ``quiet`` (config/trade_simulator.json, the 台股
session): the days left are made after it. The last line on stdout is the result Health reads.
"""
from __future__ import annotations

import contextlib
import ctypes
import json
import logging
import os
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator
from zoneinfo import ZoneInfo

import pyarrow as pa

from service.platform import project_root as process_paths
from service.platform.failure_record import record_failure
from service.trade_simulator.day_file import THREADS
from service.trade_simulator.days import DayCheck, default_root

_failure_log = logging.getLogger(__name__)
_BELOW_NORMAL_PRIORITY_CLASS = 0x4000


def quiet_hours() -> tuple[str, str]:
    document = json.loads((Path(process_paths.PROJECT_ROOT) / "config" / "trade_simulator.json").read_text(encoding="utf-8"))
    return str(document["quiet"]["from"]), str(document["quiet"]["to"])


@contextlib.contextmanager
def _only_check(root: Path) -> Iterator[bool]:
    """Whether this is the only check running: a Health that ended by force leaves its check working, and the next
    Health starts its own. The lock is the process's, so it is gone with it."""
    if os.name != "nt":
        yield True
        return
    import msvcrt

    root.mkdir(parents=True, exist_ok=True)
    with open(root / ".check.lock", "a+b") as held:
        held.seek(0)
        try:
            msvcrt.locking(held.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:   # not an error: another check holds it
            yield False
            return
        try:
            yield True
        finally:
            held.seek(0)
            msvcrt.locking(held.fileno(), msvcrt.LK_UNLCK, 1)


def _lower_priority() -> None:
    if os.name != "nt":
        return   # not an error: the App runs on Windows only
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    kernel32.SetPriorityClass.argtypes = (ctypes.c_void_p, ctypes.c_uint32)
    if not kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), _BELOW_NORMAL_PRIORITY_CLASS):
        record_failure(_failure_log, "lowering the day check's priority", ctypes.WinError(ctypes.get_last_error()))


def run() -> dict[str, Any]:
    from config.storage_settings import historical_root, storage_paths

    start, end = quiet_hours()
    now = lambda: datetime.now(ZoneInfo("Asia/Taipei"))
    may_run = lambda: not start <= now().strftime("%H:%M") < end
    progress = lambda day, done, steps: print(json.dumps({"day": day, "done": done, "steps": steps}), flush=True)
    root = default_root()
    with _only_check(root) as alone:
        if not alone:
            return {"ok": True, "busy": True}
        report = DayCheck(root, historical_root(data_root=Path(process_paths.DATA_ROOT)), storage_paths().analysis_events,
                          today=now().date().isoformat(), may_run=may_run, progress=progress).run()
    return {"ok": not report["failed"], **report}


def main() -> int:
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    _lower_priority()
    pa.set_cpu_count(THREADS)
    try:
        result = run()
    except Exception as exc:  # noqa: BLE001 -- the process's one result line says why it failed
        record_failure(_failure_log, "the trade simulator's day check", exc)
        result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
