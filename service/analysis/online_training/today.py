"""模型中心「今天的狀態」: where today stands for the automatic training, and how much data the next run will use.

Read only from what is on disk (the committed STK partitions' date totals, the session owner's settled notice, the
training state and schedule ledgers) and the clock -- the same facts the job itself decides on (job.py). Nothing here
starts, waits on or predicts a run: Health starts it when the session owner publishes the day materialized
(health/training_job_runner.js), so the only start time known in advance is a failed attempt's retry
(schedule.json `next_due_at`). A trading date whose training has not succeeded is still that after midnight: until the
next trading day's session, its retry or its end (``GAVE_UP``) is the phase, not the holiday or the wait for the open.
"""
from __future__ import annotations

from datetime import date, datetime
from pathlib import Path
from typing import Any, Callable
import logging
from service.platform import historical_totals
from service.platform.failure_record import record_failure


_failure_log = logging.getLogger(__name__)

SOURCE = "shioaji"


def date_data(historical_root: Path, day: str) -> dict[str, Any]:
    """Instruments, events and bytes on disk of one trading date's committed STK partitions: the date's index
    (service/platform/historical_totals.py), which the store's one manager keeps in line with the partitions
    (native/market_runtime/src/historical_totals.rs, run by Rust B). No file: no committed partition."""
    date_dir = Path(historical_root) / f"source={SOURCE}" / "market=STK" / f"trading_date={day}"
    out = {"date": day, "instruments": 0, "events": 0, "bytes": 0}
    try:
        partitions = historical_totals.date_partitions(date_dir)
    except (OSError, historical_totals.TotalsUnreadable) as exc:
        record_failure(_failure_log, f"reading the date index {date_dir / historical_totals.FILE_NAME}", exc)
        return {**out, "error": "TOTALS_UNREADABLE"}
    partitions = partitions or []
    return {**out, "instruments": len({str(p.get("code") or "").upper() for p in partitions}),
            "events": sum(int(p.get("events") or 0) for p in partitions),
            "bytes": sum(int(p.get("bytes") or 0) for p in partitions)}


def training_today(now: datetime, *, schedule: dict[str, Any], window_days: int, state: dict[str, Any], job: dict[str, Any] | None,
                   running: bool, available: list[str], window: tuple[list[str], list[str]], materialized_of: Callable[[str], tuple[bool, str]],
                   is_trading: Callable[[date], bool], data_of: Callable[[str], dict[str, Any]],
                   session_span: tuple[int, int]) -> dict[str, Any]:
    """`now` is Taipei time. `session_span`: the stock day session's first and last trading minute of today
    (config/trading_sessions.json, inclusive minute starts; the caller reads it, service.analysis does not import the
    market layer). See the module doc for where each other input comes from."""
    today = now.date()
    today_text = today.isoformat()
    trading = bool(is_trading(today))
    trained_today = state.get("last_trained_trading_date") == today_text
    ready, ready_reason = materialized_of(today_text) if trading else (False, "")
    # The newest trading date an automatic attempt did not train, how that attempt ended, and when the job recorded the
    # next one due; nothing else is scheduled ahead. Health retries only the date the session owner last published
    # materialized (training_job_runner.js).
    attempted = str(schedule.get("trading_date") or "")
    last = schedule.get("last_result") or {}
    unfinished = None
    if attempted > str(state.get("last_trained_trading_date") or "") and schedule.get("state") in ("WAITING", "GAVE_UP") \
            and last.get("state") != "NOT_READY":
        unfinished = {"trading_date": attempted, "state": last.get("state"), "reason": last.get("reason"),
                      "gave_up": schedule["state"] == "GAVE_UP", "attempts": schedule.get("attempts")}
    retry_at = None
    if unfinished and schedule.get("next_due_at") and materialized_of(attempted)[0]:
        try:
            retry_at = datetime.fromisoformat(str(schedule["next_due_at"])).astimezone(now.tzinfo)
        except ValueError as exc:
            record_failure(_failure_log, "parsing the training retry time", exc)

    minute = now.hour * 60 + now.minute
    of_today = unfinished is not None and attempted == today_text
    # An earlier date's is shown until today's session opens, today's from its close on.
    standing = unfinished is not None and (of_today or not trading or minute < session_span[0])
    if running:
        phase = "TRAINING"
    elif standing and unfinished["gave_up"]:
        phase = "GAVE_UP"
    elif standing and retry_at is not None:
        phase = "RETRY_WAIT"
    elif not trading:
        phase = "HOLIDAY"
    elif trained_today:
        phase = "TRAINED"
    elif minute < session_span[0]:
        phase = "BEFORE_OPEN"
    elif minute <= session_span[1]:
        phase = "IN_SESSION"
    elif not ready:
        phase = "WAITING_SEAL"
    else:
        phase = "WAITING_TRAINING"
    next_run = retry_at if phase == "RETRY_WAIT" else None

    # The next run's dates (job.training_window): the 完整 ones it trains on and the incomplete ones it only tests on.
    trained, test_only = window
    window = sorted([*trained, *test_only])
    per_date = [data_of(day) for day in window]
    return {
        "ok": True,
        "now": now.isoformat(timespec="seconds"),
        "trading_date": today_text,
        "is_trading_day": trading,
        "phase": phase,
        "materialized": bool(ready),
        "materialized_reason": ready_reason,
        "trained_today": trained_today,
        "last_finished_at": (job or {}).get("finished_at") if (job or {}).get("state") == "SUCCEEDED" else (state.get("last_success") or {}).get("finished_at"),
        # The trading date whose automatic training has not succeeded: how its last attempt ended (TIMED_OUT, FAILED,
        # INTERRUPTED) and whether it is tried again.
        "unfinished": unfinished,
        "next_run_at": next_run.isoformat(timespec="seconds") if next_run else None,
        "seconds_until_next_run": max(0, int((next_run - now).total_seconds())) if next_run else None,
        "window": {
            "trading_days": window_days,
            "dates": window,
            "trained_dates": list(trained),
            "test_only_dates": list(test_only),
            "includes_today": today_text in window,
            "instruments": max((d["instruments"] for d in per_date), default=0),
            "events": sum(d["events"] for d in per_date),
            "bytes": sum(d["bytes"] for d in per_date),
        },
        "today_data": data_of(today_text) if today_text in available else None,
    }
