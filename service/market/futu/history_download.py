"""Futu's earlier K bars for a chart scrolled to its oldest bar (個股走勢's K 棒 periods; Shioaji's counterpart is
service/market/shioaji/history_download.py).

One request downloads the 1-minute bars of up to PAGE_TRADING_DAYS dates before the asked one, plus the dates after it
the K-bar store lacks, and one page of OpenD's daily bars (about four years). They go into the store through Rust B
(service/market/history/kbar_import.py), which folds them, keeps what each date's age allows and never replaces what it
holds.

What OpenD answers (read 2026-12 from SDK 10.10): a 1-minute bar is labelled with the minute it ENDS, New York time, so
its row carries the minute before, and the 00:00 label is the previous date's 23:59. ``Session.ALL`` covers pre-market,
regular, after-hours and overnight; the default covers regular hours only. A daily bar is the regular session's
official one. Prices are asked for unadjusted (``AuType.NONE``), as the store's own days are.

OpenD's history quota counts distinct products over 30 days, not rows: a product already counted costs nothing more.
"""
from __future__ import annotations

import logging
import threading
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from config import kbar_retention_settings
from service.market.futu.instrument_code import market_of
from service.market.history.kbar_import import import_into_kbar_store, kbar_root
from service.market.history.technical_history import TechnicalHistoryReader
from service.market.shared.session_identity_contract import market_zone
from service.platform.api_call_log import api_call
from service.platform.failure_record import record_failure

_failure_log = logging.getLogger(__name__)

SESSION = "FULL"
PAGE_TRADING_DAYS = 20
# One page of daily bars: the renderer reads at most 1000 of them back at once (technical_history.py DAY_MAX_BARS).
DAILY_CALENDAR_DAYS = 1440
# Trades around the clock on New York dates: every calendar day is a date of its own, and its daily bar is its minutes'
# (Rust B folds it) -- the day OpenD's crypto daily bar covers is another one.
CRYPTO_MARKET = "CC"
MARKETS = frozenset({"US", CRYPTO_MARKET})


def _day(text: str) -> date:
    return date.fromisoformat(text)


def _runs(wanted: list[str], dates: list[str]) -> list[tuple[str, str]]:
    """The dates to download as calendar ranges: neighbours among all the trading ``dates`` go in one. A range starts
    right after the trading date before it: a Sunday evening's overnight minutes are a date of their own, which no
    trading day names."""
    place = {item: index for index, item in enumerate(dates)}
    runs: list[tuple[str, str]] = []
    for item in wanted:
        index = place[item]
        if runs and place[runs[-1][1]] == index - 1:
            runs[-1] = (runs[-1][0], item)
        else:
            after = _day(dates[index - 1]) + timedelta(days=1) if index else _day(item)
            runs.append((after.isoformat(), item))
    return runs


def minute_days(frame: Any, first: str, last: str) -> dict[str, list[list[Any]]]:
    """OpenD's 1-minute bars as ``{date: [[minute, open, high, low, close, volume], ...]}`` for the dates first..last."""
    days: dict[str, list[list[Any]]] = {}
    columns = (frame[name].tolist() for name in ("time_key", "open", "high", "low", "close", "volume"))
    for label, open_, high, low, close, volume in zip(*columns):
        start = datetime.fromisoformat(str(label)) - timedelta(minutes=1)
        day = start.date().isoformat()
        if first <= day <= last:
            days.setdefault(day, []).append([start.hour * 60 + start.minute, float(open_), float(high), float(low), float(close), float(volume)])
    return days


class FutuKBarDownloads:
    """One download per product at a time, on a thread of its own; its state is this process's memory (a request after a
    restart starts from what the store holds)."""

    def __init__(self, call: Callable[..., Any], connection: Callable[[], tuple[Any, Any]], *,
                 store_root: Callable[[], Path] = kbar_root, import_runner: Callable[[Path, dict[str, Any]], dict[str, Any]] = import_into_kbar_store,
                 now: Callable[[], datetime] | None = None) -> None:
        # call(context, method, ...) is the OpenD lifecycle's; connection() is (context, sdk), context None while away.
        self._call = call
        self._connection = connection
        self._store_root = store_root
        self._import = import_runner
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._lock = threading.Lock()
        self._status: dict[str, dict[str, Any]] = {}

    def request(self, code: str, before: str) -> dict[str, Any]:
        """Answers at once; the download runs behind it, and a product being downloaded is joined."""
        with self._lock:
            if self._status.get(code, {}).get("state") == "RUNNING":
                return dict(self._status[code])
            running = self._status[code] = {"ok": True, "code": code, "state": "RUNNING"}
        threading.Thread(target=self._run, args=(code, before), name=f"futu-kbar-older-{code}", daemon=True).start()
        return dict(running)

    def status(self, code: str) -> dict[str, Any]:
        with self._lock:
            return dict(self._status.get(code) or {"ok": True, "code": code, "state": "IDLE"})

    def _run(self, code: str, before: str) -> None:
        try:
            answer = self._download(code, before)
        except Exception as exc:
            record_failure(_failure_log, f"downloading the earlier K bars of {code} from OpenD", exc)
            answer = {"state": "FAILED", "error": str(exc)[:300]}
        with self._lock:
            self._status[code] = {"ok": True, "code": code, **answer}

    def _read(self, context: Any, code: str, first: str, last: str, **query: Any) -> Any:
        with api_call("futu", "request_history_kline", reason="older_kbars", symbols=[code]):
            return self._call(context, "request_history_kline", code, start=first, end=last, max_count=None, **query)

    def _quota_allows(self, context: Any, code: str) -> bool:
        with api_call("futu", "get_history_kl_quota", reason="older_kbars"):
            _used, remaining, counted = self._call(context, "get_history_kl_quota", get_detail=True)
        return remaining > 0 or any(str(row.get("code")) == code for row in counted)

    def _download(self, code: str, before: str) -> dict[str, Any]:
        context, sdk = self._connection()
        if context is None:
            raise ConnectionError("Futu OpenD 未連線")
        if not self._quota_allows(context, code):
            return {"state": "QUOTA_FULL"}
        market = market_of(code)
        root = self._store_root()
        held_minutes = set(TechnicalHistoryReader(root).intraday_dates(market, SESSION, code))
        # The newest date that is over: the one in progress is the live view's.
        newest = (self._now().astimezone(market_zone(market)).date() - timedelta(days=1)).isoformat()
        daily: dict[str, list[float]] = {}
        if market == CRYPTO_MARKET:
            first = _day(before) - timedelta(days=PAGE_TRADING_DAYS)
            dates = [(first + timedelta(days=n)).isoformat() for n in range((_day(newest) - first).days + 1)]
            horizon = ""
        else:
            daily = self._daily(context, sdk, code, before, newest)
            dates = sorted(daily)
            # A date past every intraday timeframe's retention keeps its daily bar only.
            horizon = kbar_retention_settings.horizons()["60"]
        if not any(item < before for item in dates):
            return {"state": "END"}
        missing = [item for item in dates if item not in held_minutes and item >= horizon]
        older = [item for item in missing if item < before][-PAGE_TRADING_DAYS:]
        wanted = older + [item for item in missing if item >= before]
        minutes: dict[str, list[list[Any]]] = {}
        session = {} if market == CRYPTO_MARKET else {"session": sdk.Session.ALL}
        for first_date, last_date in _runs(wanted, dates):
            frame = self._read(context, code, f"{first_date} 00:00:00", f"{_day(last_date) + timedelta(days=1)} 00:00:00",
                               ktype=sdk.KLType.K_1M, autype=sdk.AuType.NONE, **session)
            minutes.update(minute_days(frame, first_date, last_date))
        if market == CRYPTO_MARKET and not any(item < before for item in minutes):
            return {"state": "END"}
        days = [{"date": item, "minutes": minutes.get(item, []), **({"daily": daily[item]} if item in daily else {})}
                for item in sorted(set(daily) | set(minutes))]
        self._import(root, {"source": "futu", "market": market, "session": SESSION, "code": code, "days": days})
        answer: dict[str, Any] = {"state": "DONE", "rows": sum(len(rows) for rows in minutes.values())}
        # The minute dates written, for the chart to read back; none when only daily bars came.
        if minutes:
            answer.update(start_date=min(minutes), end_date=max(minutes))
        return answer

    def _daily(self, context: Any, sdk: Any, code: str, before: str, newest: str) -> dict[str, list[float]]:
        frame = self._read(context, code, (_day(before) - timedelta(days=DAILY_CALENDAR_DAYS)).isoformat(), newest,
                           ktype=sdk.KLType.K_DAY, autype=sdk.AuType.NONE)
        columns = (frame[name].tolist() for name in ("time_key", "open", "high", "low", "close", "volume"))
        return {str(label)[:10]: [float(value) for value in values] for label, *values in zip(*columns)}
