"""The 1-minute bars and the prints of the days the ledgers day-traded: one small store, kept forever.

The K-bar store (技術分析) folds an old date into coarser bars and drops it after its retention, and a stop a few 升降單位
from an entry cannot be judged on a 15-minute bar. A traded day is evidence for the trades made on it, like the raw
history Market Runtime keeps of every traded code, so its minutes are kept here whole. app_api is the one writer.

A day is copied from the K-bar store when that still holds its minutes, else asked of the broker -- only when the user
presses 補齊走勢 (docs/decisions.md: history is not downloaded behind the user's back). Its prints (daytrade_ticks.py), which
say what came first inside a minute, are copied from Market Runtime's record of the day.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import zlib
from collections import defaultdict
from contextlib import closing
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Mapping

from service.platform.failure_record import record_failure

_log = logging.getLogger(__name__)
_TAIPEI = timezone(timedelta(hours=8))
# A day's bars are whole once its closing auction has printed.
DAY_COMPLETE = time(14, 0)
# Days asked of the provider in one request.
BATCH_DAYS = 20

Key = tuple[str, str, str]   # (market, code, trading date): STK or IDX
QUOTA_NOTE = "今天的永豐歷史資料額度已用完，剩下的明天再補"


class TradeDayBars:
    """`fetch(market, code, dates)` answers {"state": "DONE" | "QUOTA_FULL", "days": [{"date", "minutes"}]}, each minute
    [minute, open, high, low, close, volume]; `local(market, code, date)` the K-bar store's minutes of a day, or [];
    `prints(code, date)` a stock's day as daytrade_ticks.py's rows, or [] where this machine did not record it."""

    def __init__(self, path: Path, *, fetch: Callable[[str, str, list[str]], dict[str, Any]],
                 local: Callable[[str, str, str], list[list[float]]], prints: Callable[[str, str], list[list[float]]] = lambda _code, _day: [],
                 clock: Callable[[], datetime] = lambda: datetime.now(_TAIPEI)) -> None:
        self._path = Path(path)
        self._fetch = fetch
        self._local = local
        self._prints = prints
        self._clock = clock
        self._lock = threading.Lock()
        self._run: dict[str, Any] = {"state": "IDLE", "done": 0, "total": 0, "error": ""}
        self._stopping = False
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as conn, conn:
            conn.execute("CREATE TABLE IF NOT EXISTS day_bars (market TEXT NOT NULL, code TEXT NOT NULL, trading_date TEXT NOT NULL, "
                         "minutes TEXT NOT NULL, source TEXT NOT NULL, stored_at TEXT NOT NULL, PRIMARY KEY(market, code, trading_date))")
            conn.execute("CREATE TABLE IF NOT EXISTS day_ticks (code TEXT NOT NULL, trading_date TEXT NOT NULL, rows BLOB NOT NULL, source TEXT NOT NULL, "
                         "stored_at TEXT NOT NULL, PRIMARY KEY(code, trading_date))")
            conn.execute("CREATE TABLE IF NOT EXISTS worked_out (kind TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(kind, name))")

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self._path, timeout=15.0)

    def read(self, keys: Iterable[Key]) -> dict[Key, list[tuple[int, float, float, float, float]]]:
        """The held days among `keys`, each bar (minute, open, high, low, close). An index day the broker had nothing of is []."""
        wanted = set(keys)
        with closing(self._connect()) as conn:
            rows = conn.execute("SELECT market, code, trading_date, minutes FROM day_bars").fetchall()
        return {(market, code, day): [(int(row[0]), *map(float, row[1:5])) for row in json.loads(minutes)]
                for market, code, day, minutes in rows if (market, code, day) in wanted}

    def read_ticks(self, days: Iterable[tuple[str, str]]) -> Iterator[tuple[tuple[str, str], list[list[float]]]]:
        """The held ones of `days` (code, date) with their rows, one at a time: a day is large."""
        wanted = set(days)
        with closing(self._connect()) as conn:
            for code, day in sorted(wanted.intersection(conn.execute("SELECT code, trading_date FROM day_ticks"))):
                blob = conn.execute("SELECT rows FROM day_ticks WHERE code = ? AND trading_date = ?", (code, day)).fetchone()[0]
                yield (code, day), json.loads(zlib.decompress(blob))

    def save_ticks(self, code: str, day: str, rows: list[list[float]], source: str) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute("INSERT OR REPLACE INTO day_ticks VALUES(?,?,?,?,?)",
                         (code, day, zlib.compress(json.dumps(rows, separators=(",", ":")).encode()), source, self._clock().isoformat(timespec="seconds")))

    def stamps(self) -> dict[tuple[str, str], tuple[str, str]]:
        """When each stock's day was stored: its bars, its prints ("": not held)."""
        with closing(self._connect()) as conn:
            bars = {(code, day): at for code, day, at in conn.execute("SELECT code, trading_date, stored_at FROM day_bars WHERE market = 'STK'")}
            ticks = {(code, day): at for code, day, at in conn.execute("SELECT code, trading_date, stored_at FROM day_ticks")}
        return {key: (bars.get(key, ""), ticks.get(key, "")) for key in bars.keys() | ticks.keys()}

    def origin(self, code: str, day: str, prints: bool) -> tuple[str, str] | None:
        """Where a stock's held day came from and when it was stored: its prints, or its bars."""
        table, more = ("day_ticks", "") if prints else ("day_bars", " AND market = 'STK'")
        with closing(self._connect()) as conn:
            return conn.execute(f"SELECT source, stored_at FROM {table} WHERE code = ? AND trading_date = ?{more}", (code, day)).fetchone()

    def kept(self, kind: str, digests: Mapping[str, str]) -> Iterator[tuple[str, bytes]]:
        """What was worked out of the held days (daytrade_kept.py) under the names in `digests`, where it is of that digest."""
        with closing(self._connect()) as conn:
            for name, digest, value in conn.execute("SELECT name, digest, value FROM worked_out WHERE kind = ?", (kind,)):
                if digests.get(name) == digest:
                    yield name, value

    def keep(self, kind: str, rows: Iterable[tuple[str, str, bytes]]) -> None:
        with closing(self._connect()) as conn, conn:
            conn.executemany("INSERT OR REPLACE INTO worked_out VALUES(?,?,?,?)", [(kind, *row) for row in rows])

    def _bring_ticks(self, days: Iterable[tuple[str, str]]) -> None:
        """The prints of `days` this machine recorded itself."""
        with closing(self._connect()) as conn:
            held = set(conn.execute("SELECT code, trading_date FROM day_ticks"))
        for code, day in sorted(set(days) - held):
            if self._stopping:
                return
            try:
                rows = self._prints(code, day)
            except (OSError, ValueError) as exc:
                record_failure(_log, f"reading the recorded prints of {code} on {day}", exc)
                continue
            if rows:
                self.save_ticks(code, day, rows, "market_runtime")

    def missing(self, keys: Iterable[Key]) -> list[Key]:
        """The closed days among `keys` this store does not hold."""
        now = self._clock().astimezone(_TAIPEI)
        last = now.date().isoformat() if now.time() >= DAY_COMPLETE else (now.date() - timedelta(days=1)).isoformat()
        with closing(self._connect()) as conn:
            held = set(conn.execute("SELECT market, code, trading_date FROM day_bars"))
        return sorted(key for key in set(keys) - held if key[2] <= last)

    def save(self, market: str, code: str, day: str, minutes: list[list[float]], source: str) -> None:
        with closing(self._connect()) as conn, conn:
            conn.execute("INSERT OR REPLACE INTO day_bars VALUES(?,?,?,?,?,?)",
                         (market, code, day, json.dumps(minutes, separators=(",", ":")), source, self._clock().isoformat(timespec="seconds")))

    @property
    def version(self) -> int:
        """Moves with every day written, by either ledger's process: what was computed from the bars is computed again."""
        with closing(self._connect()) as conn:
            return conn.execute("SELECT (SELECT COALESCE(MAX(rowid), 0) FROM day_bars) + (SELECT COALESCE(MAX(rowid), 0) FROM day_ticks)").fetchone()[0]

    def status(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._run)

    def start(self, keys: Iterable[Key]) -> dict[str, Any]:
        """Brings the missing days in, behind the answer; one run at a time."""
        with self._lock:
            if self._run["state"] == "RUNNING":
                return dict(self._run)
            keys = list(keys)
            missing = self.missing(keys)
            self._run = {"state": "RUNNING" if missing else "DONE", "done": 0, "total": len(missing), "error": ""}
            if missing:
                threading.Thread(target=self._bring, args=(missing, [(code, day) for market, code, day in keys if market == "STK"]), name="trade-day-bars", daemon=True).start()
            return dict(self._run)

    def stop(self) -> None:
        """No further request to the provider: the one in flight is the last."""
        self._stopping = True

    def _advance(self, count: int = 1) -> None:
        with self._lock:
            self._run["done"] += count

    def _finish(self, state: str, error: str = "") -> None:
        with self._lock:
            self._run.update(state=state, error=error)

    def _bring(self, missing: list[Key], stock_days: list[tuple[str, str]]) -> None:
        try:
            wanted: dict[tuple[str, str], list[str]] = defaultdict(list)
            for market, code, day in missing:
                minutes = self._local(market, code, day)
                if minutes:
                    self.save(market, code, day, minutes, "kbar_store")
                    self._advance()
                else:
                    wanted[(market, code)].append(day)
            for (market, code), days in wanted.items():
                for at in range(0, len(days), BATCH_DAYS):
                    if self._stopping:
                        return self._finish("IDLE")
                    asked = days[at:at + BATCH_DAYS]
                    answer = self._fetch(market, code, asked)
                    brought = {day["date"]: day["minutes"] for day in answer.get("days") or []}
                    for day in asked:
                        # A stock the user traded that day has minutes: none is an answer to ask for again.
                        if brought.get(day) or (day in brought and market == "IDX"):
                            self.save(market, code, day, brought[day], "shioaji")
                            self._advance()
                    if answer.get("state") == "QUOTA_FULL":
                        self._bring_ticks(stock_days)
                        return self._finish("QUOTA_FULL", QUOTA_NOTE)
            self._bring_ticks(stock_days)
            self._finish("DONE")
        except Exception as exc:
            record_failure(_log, "bringing the traded days' minute bars", exc)
            self._finish("FAILED", "走勢補到一半失敗，請再按一次")
