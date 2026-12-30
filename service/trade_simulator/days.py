"""The days 交易模擬 can draw, and the check that adds new ones.

``<storage>/trade-simulator/`` holds one folder per ready day (day_file.py) and ``days.json``, the ledger of every day
looked at: ready, left_out (it does not qualify; why) or failed (why). A day is looked at again only when what was
recorded of it changes. The files are kept for good, also after the raw history they were made from is pruned.

One writer: the job (job.py). The API only reads.
"""
from __future__ import annotations

import json
import logging
import shutil
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Callable

from service.market.history.historical_store import HistoricalStore
from service.platform.atomic_files import read_text_shared, write_json_atomic
from service.platform.failure_record import record_failure
from service.trade_simulator.day_file import FORMAT, DayBuilder, DayLeftOut, UsHours

_failure_log = logging.getLogger(__name__)

SCHEMA = "trade-simulator-days-v1"
READY, LEFT_OUT, FAILED = "ready", "left_out", "failed"
FILES = ("day.json.zst", "trades.zst", "books.zst")
# A US partition not stored this many days after its date is not coming.
US_LATEST_DAYS = 4


class LedgerDamaged(ValueError):
    """The ledger exists and cannot be read as one."""


def default_root() -> Path:
    from config.storage_settings import storage_paths

    return storage_paths().trade_simulator


def read_ledger(root: Path) -> dict[str, Any]:
    """The ledger, or an empty one before the first check. Raises LedgerDamaged."""
    path = root / "days.json"
    try:
        value = json.loads(read_text_shared(path))
    except FileNotFoundError:  # not an error: no check has run yet
        return {"schema": SCHEMA, "days": {}}
    except ValueError as exc:
        raise LedgerDamaged(f"{path}: {exc}") from exc
    if not isinstance(value, dict) or value.get("schema") != SCHEMA or not isinstance(value.get("days"), dict):
        raise LedgerDamaged(f"{path} is not a {SCHEMA} document")
    return value


def ready_days(root: Path) -> dict[str, dict[str, Any]]:
    """The days that can be drawn, newest first: a day still in an older format is not one until it is made again."""
    days = read_ledger(root)["days"]
    return {day: days[day] for day in sorted(days, reverse=True) if days[day].get("state") == READY and days[day].get("format") == FORMAT}


def day_file(root: Path, day: str, name: str) -> Path | None:
    """One file of a ready day, or None: an unknown day or name is no path."""
    if name not in FILES or day not in ready_days(root):
        return None
    path = root / day / name
    return path if path.is_file() else None


class DayCheck:
    """Looks at every recorded day the ledger does not answer for yet and makes the ones that qualify."""

    def __init__(self, root: Path, history: Path, analysis_events: Path, *, today: str, may_run: Callable[[], bool] = lambda: True,
                 progress: Callable[[str, int, int], None] = lambda day, done, steps: None) -> None:
        self.root, self.history, self.analysis_events = root, history, analysis_events
        self.today, self.may_run, self.progress = today, may_run, progress
        self.taiwan, self.us = HistoricalStore(history, source="shioaji"), HistoricalStore(history, source="futu")

    def _recorded(self, day: str) -> list[str]:
        """What is stored of the day's Taiwan stocks and of each US date it falls on: a part changes when it is stored
        again, "" when it is not (or no longer) stored."""
        return [store.fingerprint(market, name) if store.list_codes(name, market) else ""
                for store, market, name in ((self.taiwan, "STK", day), *((self.us, "US", name) for name in UsHours.of(day).dates))]

    @staticmethod
    def _answered(held: dict[str, Any] | None, recorded: list[str]) -> bool:
        """Whether the ledger's answer still stands: nothing was stored since that it was not made from. A part pruned
        since changes nothing."""
        return bool(held) and held["state"] != FAILED and held["format"] == FORMAT and all(now in ("", before) for now, before in zip(recorded, held["recorded"], strict=True))

    def _waiting(self, day: str, us_dates: set[str]) -> bool:
        """Whether a US date the day falls on is still to be stored: 台股's last half hour is the next US date's."""
        return any(name not in us_dates and date.fromisoformat(self.today) - date.fromisoformat(name) < timedelta(days=US_LATEST_DAYS) for name in UsHours.of(day).dates)

    def run(self) -> dict[str, Any]:
        """Every day still to look at, the newest first, until done or `may_run` says to stop. The ledger is written after
        each day, so what is done stays done; its own ``format`` is the one of the last check that looked at every day, by
        which Health sees that the days are to be made again (or that making them was cut short)."""
        self.root.mkdir(parents=True, exist_ok=True)
        self._sweep()
        ledger = read_ledger(self.root)
        days, us_dates = ledger["days"], set(self.us.list_dates("US"))
        report: dict[str, Any] = {"ready": [], "left_out": [], "failed": [], "waiting": [], "unfinished": []}
        for day in self.taiwan.list_dates("STK"):
            if day >= self.today and not self._sealed(day):
                continue
            recorded, held = self._recorded(day), days.get(day)
            if self._answered(held, recorded):
                continue
            if self._waiting(day, us_dates):
                report["waiting"].append(day)
            elif not self.may_run():
                report["unfinished"].append(day)
            else:
                days[day] = {**self._make(day), "recorded": recorded, "format": FORMAT, "checked_at": datetime.now().astimezone().isoformat(timespec="seconds")}
                report[days[day]["state"]].append(day)
                self._write(ledger, report)
        ledger["format"] = FORMAT
        self._write(ledger, report)
        return report

    def _sealed(self, day: str) -> bool:
        """Whether today's session is already stored: its manifests exist only once it was closed and written."""
        return bool(self.taiwan.list_codes(day, "STK"))

    def _write(self, ledger: dict[str, Any], report: dict[str, Any]) -> None:
        write_json_atomic(self.root / "days.json", {**ledger, "checked_at": datetime.now().astimezone().isoformat(timespec="milliseconds"),
                                                    "waiting": report["waiting"], "unfinished": report["unfinished"]}, compact=True)

    def _make(self, day: str) -> dict[str, Any]:
        making = self.root / f".making-{day}-{uuid.uuid4().hex[:8]}"
        making.mkdir()
        try:
            kept = DayBuilder(self.history, self.analysis_events, progress=lambda done, steps: self.progress(day, done, steps)).build(day, making)
            target = self.root / day
            if target.exists():
                shutil.rmtree(target)
            making.rename(target)
            return {"state": READY, **kept, "bytes": sum((target / name).stat().st_size for name in FILES)}
        except DayLeftOut as reason:   # not an error: the day does not qualify; the ledger keeps why
            if (self.root / day).exists():
                shutil.rmtree(self.root / day)
            return {"state": LEFT_OUT, "reason": str(reason)}
        except Exception as exc:  # noqa: BLE001 -- one day that cannot be made must not stop the others
            record_failure(_failure_log, f"making the trade simulator's day {day}", exc)
            return {"state": FAILED, "reason": f"{type(exc).__name__}: {exc}"}
        finally:
            if making.exists():
                shutil.rmtree(making, ignore_errors=True)

    def _sweep(self) -> None:
        """Folders a run that was ended left half made."""
        for path in self.root.glob(".making-*"):
            shutil.rmtree(path, ignore_errors=True)
