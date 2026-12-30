"""技術分析's history: one product's local days, a page at a time, newest pages first.

Read-only and local: a day is shown only when this machine holds it, and a query never asks a broker. The one store is
the K-bar store (native/analysis_runtime/src/kbar_store.rs): one file per product, written by Rust B at the close of
each session and by a download job, each date already folded to every N-minute timeframe its age still keeps (cut on
that day's own sessions, a US half day's included), its daily bar kept forever.

A date goes out with those bars as Rust B wrote them (``frames``: timeframe -> rows); nothing here folds a bar or
reads a session's hours. The weekly and monthly candles are made from the daily bars by the renderer
(features/realtime/technical_series.js).
"""
from __future__ import annotations

import json
import logging
import re
from collections import OrderedDict
from pathlib import Path
from threading import Lock
from typing import Any

from config import kbar_retention_settings
from service.market.shared import volume as vol
from service.platform.failure_record import record_failure

_failure_log = logging.getLogger(__name__)

MINUTE_PAGE_DAYS = 5
MINUTE_MAX_DAYS = 20
DAY_PAGE_BARS = 260
DAY_MAX_BARS = 1000

SOURCE_STORE = "kbar_store"
# The file format Rust B writes (kbar_store.rs SCHEMA): a file of any other is unreadable here.
STORE_SCHEMA = "kbar-code-v2"

_FUTU_MARKETS = frozenset({"US", "HK", "SH", "SZ", "CC"})
# Paging through a product reads its one file again and again; a handful of parsed files covers the charts on screen.
_CACHED_FILES = 8
_EMPTY: dict[str, Any] = {"daily": {}, "intraday": {}}

_CODE = re.compile(r"[A-Z0-9][A-Z0-9._-]{0,31}")
_MARKET = re.compile(r"[A-Z]{2,5}")
_SESSION = re.compile(r"[A-Z]{2,12}")


def valid_code(code: str) -> bool:
    return _CODE.fullmatch(code) is not None and ".." not in code


def valid_scope(market: str, session: str) -> bool:
    return _MARKET.fullmatch(market) is not None and _SESSION.fullmatch(session) is not None


def source_of(market: str) -> str:
    """The provider whose store and broker a market's K bars are."""
    return "futu" if market in _FUTU_MARKETS else "shioaji"


class TechnicalHistoryReader:
    """Pages of one product's minute days and daily bars."""

    def __init__(self, kbar_root: Path) -> None:
        self.kbar_root = Path(kbar_root)
        self._lock = Lock()
        self._files: OrderedDict[Path, tuple[tuple[int, int], dict[str, Any]]] = OrderedDict()
        # Files already reported as unreadable: one failure record per version of a file, not one per request.
        self._reported: set[tuple[str, tuple[int, int]]] = set()

    def _path(self, market: str, code: str) -> Path:
        return self.kbar_root / f"source={source_of(market)}" / f"market={market}" / f"{code}.json"

    def _report(self, path: Path, stamp: tuple[int, int], exc: Exception) -> None:
        key = (str(path), stamp)
        with self._lock:
            if key in self._reported:
                return
            self._reported.add(key)
        record_failure(_failure_log, f"reading the K-bar file {path}", exc)

    def _sessions(self, market: str, code: str) -> dict[str, Any]:
        path = self._path(market, code)
        try:
            info = path.stat()
        except FileNotFoundError:  # not an error: a product this machine holds no K bars of
            return {}
        stamp = (info.st_mtime_ns, info.st_size)
        with self._lock:
            held = self._files.get(path)
            if held and held[0] == stamp:
                self._files.move_to_end(path)
                return held[1]
        try:
            doc = json.loads(path.read_bytes())
            if doc.get("schema") != STORE_SCHEMA:
                raise ValueError(f"schema {doc.get('schema')!r}, expected {STORE_SCHEMA!r}")
            sessions = doc["sessions"]
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            self._report(path, stamp, exc)
            return {}
        with self._lock:
            self._files[path] = (stamp, sessions)
            while len(self._files) > _CACHED_FILES:
                self._files.popitem(last=False)
        return sessions

    def _session(self, market: str, session: str, code: str) -> dict[str, Any]:
        return self._sessions(market, code).get(session, _EMPTY)

    def held_dates(self, market: str, session: str, code: str) -> set[str]:
        """Every date the store holds of one product's session, at any timeframe: a held date needs no download. An
        unreadable file is recorded once and holds nothing."""
        held = self._session(market, session, code)
        return set(held.get("daily", {})) | set(held.get("intraday", {}))

    def intraday_dates(self, market: str, session: str, code: str) -> list[str]:
        """The dates the store holds intraday bars of."""
        return sorted(self._session(market, session, code).get("intraday", {}))

    def minute_days(self, market: str, session: str, code: str, before: str | None, limit: int | None) -> dict[str, Any]:
        """Up to `limit` trading days before `before` (oldest first), each with the bars of every timeframe it holds, and
        where the next older page starts."""
        count = max(1, min(int(limit or MINUTE_PAGE_DAYS), MINUTE_MAX_DAYS))
        intraday = self._session(market, session, code)["intraday"]
        days: list[dict[str, Any]] = []
        next_before = None
        for trading_date in sorted(intraday, reverse=True):
            if before and trading_date >= before:
                continue
            if len(days) == count:
                next_before = days[-1]["trading_date"]
                break
            days.append({"trading_date": trading_date, "source": SOURCE_STORE, "frames": intraday[trading_date]})
        days.reverse()
        return {"code": code, "market": market, "session": session, "resolution": "minute", "days": days, "next_before": next_before,
                "horizons": kbar_retention_settings.horizons()}

    def minutes_of(self, market: str, session: str, code: str, trading_date: str) -> list[list[Any]]:
        """A held day's 1-minute rows; [] when it is not held or already folded into coarser bars."""
        frames = self._session(market, session, code)["intraday"].get(trading_date) or {}
        return list(frames.get("1") or [])

    def day_closes(self, market: str, session: str, code: str, trading_date: str, previous_date: str) -> dict[str, Any]:
        """One held day as the closes of its finest timeframe, each at its bar's start, and the close of
        `previous_date`, the trading day before it (None when not held)."""
        held = self._session(market, session, code)
        frames = held["intraday"].get(trading_date) or {}
        rows = frames[min(frames, key=int)] if frames else []
        before = held["daily"].get(previous_date)
        return {"points": [{"time": f"{int(row[0]) // 60:02d}:{int(row[0]) % 60:02d}", "price": row[4]} for row in rows],
                "prev_close": before[3] if before else None}

    def daily_bars(self, market: str, session: str, code: str, before: str | None, limit: int | None) -> dict[str, Any]:
        """Up to `limit` daily bars before `before` (oldest first), and where the next older page starts."""
        count = max(1, min(int(limit or DAY_PAGE_BARS), DAY_MAX_BARS))
        bars: dict[str, dict[str, Any]] = {}
        for trading_date, (open_, high, low, close, volume) in self._session(market, session, code)["daily"].items():
            bars[trading_date] = {"trading_date": trading_date, "open": open_, "high": high, "low": low, "close": close,
                                  "volume": vol.wire(vol.to_volume(volume)), "source": SOURCE_STORE}
        dates = sorted(date for date in bars if not before or date < before)
        page = dates[-count:]
        return {"code": code, "market": market, "session": session, "resolution": "day", "bars": [bars[date] for date in page],
                "next_before": page[0] if len(dates) > count else None}
