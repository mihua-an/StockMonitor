"""One recorded day as 交易模擬 replays it: every Taiwan stock, the indexes, 台指期, the US stocks that traded in the same
hours, the rule events and the model's probabilities of that day, in three zstd files:

    day.json.zst   references, minute histories, index and futures quotes, events, model probabilities, and where each
                   product's rows sit in the other two (`tapes`: [first, count] of the prints, then of the books, in int32)
    trades.zst     every product's prints, six int32 a row: time, price, volume, side, flags, books before it
    books.zst      every product's order books, int32: time, trial flag, then price and volume of each bid and ask level

Times are ms from 00:00 (Asia/Taipei) of the day, prices are in the store's scale (1/10000).

A day is left out when most of its stocks' books are broken (books.py) or no US stock traded while 台股 was open (user
12-26); in a day that is kept, a stock whose books are broken is left out.
"""
from __future__ import annotations

import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field as dataclass_field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc

from config.market_holidays import futu_trading_day
from service.account.capital import settlement_date
from service.market.history.historical_store import HistoricalStore
from service.market.shared.session_identity_contract import closing_publication, market_sessions, session_minute_span, session_windows
from service.platform import project_root as process_paths
from service.trade_simulator import books
from service.trade_simulator.columns import COUNT_FIELDS, PRINTS, QUOTE_FIELDS, QUOTES, book_levels, field, kinds, payload_of, read_columns

# Shared with Health, which starts the check that makes every day again when it changed.
FORMAT: int = json.loads((Path(process_paths.PROJECT_ROOT) / "config" / "trade_simulator.json").read_text(encoding="utf-8"))["day_format"]
THREADS = 3
TAIPEI, NEW_YORK = ZoneInfo("Asia/Taipei"), ZoneInfo("America/New_York")
OPEN, CLOSE = session_minute_span("shioaji", "STK", "DAY")
# The replay runs until no closing match of 台股 can come any more.
END = (closing_publication("shioaji", "STK", "DAY") or CLOSE) + 1
FUTURES_OPEN = session_minute_span("shioaji", "FUT", "DAY")[0]
US_REGULAR_OPEN = next(held["open"] for held in market_sessions("futu", "US") if held["session"] == "REGULAR")
US_OVERNIGHT_OPEN = next(held["open"] for held in market_sessions("futu", "US") if held["session"] == "OVERNIGHT" and not held["continues"])
TXF = "TXFR1"
TRIAL, AUCTION, NO_LAST_SALE = 1, 2, 4
EVENT_FIELDS = ("event_id", "event_origin", "rule_id", "label", "direction", "priority", "trigger_minute", "triggered_at_ns", "trading_date",
                "code", "market", "session", "state", "revision", "detail", "value", "threshold", "unit")


class DayLeftOut(Exception):
    """The day is not one to practise on; the message is the reason kept in the ledger."""


@dataclass(frozen=True)
class UsHours:
    """The US dates 台股's day falls on, and how its minutes map: a Taipei minute plus `shift` is a minute of the first
    US date (1440 and later are the next one's). `first`: the Taipei minute the US stocks are read from, 台指期's open
    or the open of their 夜盤 before it, so the rolling windows at 09:00 have the whole session behind them."""
    dates: tuple[str, ...]
    shift: int
    summer: bool
    first: int

    @classmethod
    def of(cls, day: str) -> "UsHours":
        midnight = datetime.fromisoformat(day).replace(tzinfo=TAIPEI)
        at = lambda minute: (midnight + timedelta(minutes=minute)).astimezone(NEW_YORK)
        opened = at(OPEN)
        shift = opened.hour * 60 + opened.minute - OPEN
        first = min(FUTURES_OPEN, US_OVERNIGHT_OPEN - shift)
        return cls(dates=tuple(sorted({at(first).date().isoformat(), at(END).date().isoformat()})), shift=shift, summer=bool(opened.dst()), first=first)

    @property
    def regular(self) -> str:
        """The US date whose day sessions 日盤 shows meanwhile: the newest trading day by then (us_session.rs)."""
        day = date.fromisoformat(self.dates[0])
        while not futu_trading_day("US", day):
            day -= timedelta(days=1)
        return day.isoformat()


@dataclass
class _Piece:
    """What one product or subject adds to the day."""
    doc: dict[str, dict[str, Any]] = dataclass_field(default_factory=dict)
    tape: tuple[str, bytes, bytes] | None = None
    broken: bool = False


def _packed(columns: list[np.ndarray]) -> bytes:
    return np.column_stack(columns).astype("<i4").tobytes() if len(columns[0]) else b""


def _tape(tables: list[pa.Table | None], midnight_ms: int, depth: int, gap_ms: int) -> tuple[dict[str, Any], bytes, bytes, np.ndarray, np.ndarray]:
    """Prints and books as integer rows. A print names how many books came before it, so their order is kept; of the
    books inside one `gap_ms` with no print between them the last is kept, at its own time. Also the times (ms of the
    day) of every real book and print, which say whether the books are whole."""
    held = [table for table in tables if table is not None]
    if not held:
        return {"delay_ms": None}, b"", b"", np.empty(0), np.empty(0)
    table = pa.concat_tables(held).combine_chunks()
    payload = payload_of(table)
    kind = kinds(payload)
    exchange, received = table["exchange_ts_ns"].to_numpy(), table["a_received_ns"].to_numpy()
    after_hours = field(payload, "after_hours", False)
    trade, book = (kind == "trade") & ~after_hours, (kind == "order_book") & ~after_hours
    clock = exchange // 1_000_000 - midnight_ms
    trial = field(payload, "simtrade", False)
    before = np.cumsum(trade)
    books_at = np.flatnonzero(book)
    kept = books_at
    if len(books_at):
        group = np.column_stack([before[books_at], clock[books_at] // gap_ms, trial[books_at]])
        kept = books_at[np.append(np.any(group[1:] != group[:-1], axis=1), True)]
    columns = [clock[kept], trial[kept].astype(int)]
    shown = payload.take(pa.array(kept)) if len(kept) else None
    for side in ("bids", "asks"):
        columns += book_levels(pc.struct_field(shown, side), depth) if shown is not None else [np.empty(0)] * depth * 2
    at = np.flatnonzero(trade)
    flags = trial[at] * TRIAL + field(payload, "auction", False)[at] * AUCTION + field(payload, "no_last_sale", False)[at] * NO_LAST_SALE
    trades = _packed([clock[at], field(payload, "price")[at], np.rint(field(payload, "volume")[at]), field(payload, "side")[at], flags, np.searchsorted(kept, at)])
    delay = round(float(np.median((received[at] - exchange[at]) / 1e6))) if len(at) else None
    return {"delay_ms": delay}, trades, _packed(columns), clock[book], clock[trade]


def _quotes(table: pa.Table | None, midnight_ms: int, index: bool) -> list[list[Any]]:
    """The quotes of an index: time, QUOTE_FIELDS, COUNT_FIELDS (a quote without the counts keeps the ones before it).
    Of 台指期: time, QUOTE_FIELDS and what the quote traded itself -- its prints, and of a minute without one the quotes
    that say its price, the ones Rust B makes the minute from (accum.rs `apply`, `recompute_inputs`)."""
    if table is None:
        return []
    payload = payload_of(table)
    use = np.flatnonzero((kinds(payload) == "quote") & (field(payload, "current") > 0))
    if not len(use):
        return []
    clock = table["exchange_ts_ns"].to_numpy() // 1_000_000 - midnight_ms
    if not index:
        traded, minute = field(payload, "volume")[use] > 0, clock[use] // 60_000
        use = use[traded | ~np.isin(minute, minute[traded])]
    columns = [clock[use], *(np.rint(field(payload, name)[use]) for name in (*QUOTE_FIELDS, *(() if index else ("volume",))))]
    if index:
        for name in COUNT_FIELDS:
            values = field(payload, name, -1)
            columns.append(values[np.maximum.accumulate(np.where(values >= 0, np.arange(len(values)), 0))][use])
    width = 1 + len(QUOTE_FIELDS) + (not index)
    return [[*row[:width], *(None if value < 0 else value for value in row[width:])] for row in np.column_stack(columns).astype("int64").tolist()]


def _comparison(summary: dict[str, Any]) -> int | None:
    """What 漲跌 is measured from: 參考價, else 昨收 (Rust B wrote Reference::comparison_price)."""
    return summary.get("reference_price")


def _minutes(state: dict[str, Any]) -> list[list[Any]]:
    """[minute, open, high, low, close, volume, average, amount, traded] of a folded session; traded as Rust B says it
    (accum.rs `Minute::traded`): a minute not recorded whole did, one that only carries the price on did not."""
    return [[int(key), m["open"], m["high"], m["low"], m["close"], m["volume"], m["average"], round(m["amount"], 2), m["quality"] != "NO_TRADE_SYNTHETIC"]
            for key, m in sorted((state.get("minute_trend") or {}).items(), key=lambda item: int(item[0])) if m["close"]]


class DayBuilder:
    """Makes one day's files from the historical store. `progress(done, steps)` is told after each product."""

    def __init__(self, root: Path, analysis_events: Path, *, progress: Callable[[int, int], None] = lambda done, steps: None) -> None:
        self.taiwan, self.us = HistoricalStore(root, source="shioaji"), HistoricalStore(root, source="futu")
        self.analysis_events = analysis_events
        self.progress = progress

    # ------------------------------------------------------------------ the store
    def _state(self, store: HistoricalStore, market: str, code: str, day: str, session: str) -> dict[str, Any]:
        return (store.state(market, code, day, session) or {}).get("state") or {}

    def _columns(self, store: HistoricalStore, market: str, code: str, day: str, session: str, payload: pa.StructType, **stretch: Any) -> pa.Table | None:
        found = store.partitions(market, code, day, session)
        manifest = store.manifest(market, code, day, session)
        return read_columns(found[0], payload, expected=int(manifest["event_count"]), **stretch) if found and manifest else None

    def us_stocks(self, day: str) -> list[str]:
        """The US stocks recorded as traded while 台股 was open: a partition may hold only the hours before or after it."""
        hours = UsHours.of(day)
        first = OPEN + hours.shift
        inside = ((hours.dates[0], first, 1440), (hours.dates[-1], 0, first + CLOSE - OPEN - 1440))
        def traded(code: str) -> bool:
            return any(low <= row[0] < high and row[8] for name, low, high in inside for row in _minutes(self._state(self.us, "US", code, name, "FULL")))
        return [code for code in self.us.list_codes(hours.dates[0], "US") if traded(code)]

    # ------------------------------------------------------------------ the day
    def build(self, day: str, out: Path) -> dict[str, Any]:
        """Writes the day's files into `out` (an empty folder of the caller's) and answers what the ledger keeps of it.
        Raises DayLeftOut when the day does not qualify."""
        us = self.us_stocks(day)
        if not us:
            raise DayLeftOut("台股盤中沒有美股成交")
        stocks = [code for code in self.taiwan.list_codes(day, "STK") if any(row[8] for row in _minutes(self._state(self.taiwan, "STK", code, day, "DAY")))]
        earlier = next((other for other in self.taiwan.list_dates("STK") if other < day), None)
        midnight = int(datetime.fromisoformat(day).replace(tzinfo=TAIPEI).timestamp() * 1000)
        work: list[Callable[[], _Piece]] = [lambda: self._index_quotes(day, midnight), lambda: self._futures(day, midnight), lambda: self._events(day, midnight, set(stocks)),
                                            *(lambda code=code: self._us_stock(day, midnight, code) for code in us),
                                            *(lambda code=code: self._stock(day, midnight, code, earlier) for code in stocks)]
        hours = UsHours.of(day)
        doc: dict[str, Any] = {"format": FORMAT, "day": day, "us_dates": list(hours.dates), "us_shift": hours.shift, "us_from": hours.first, "us_summer": hours.summer, "us_regular": hours.regular,
                               "us_closes": {name: self._us_close(name) for name in (hours.dates[0], hours.regular)},
                               "settles": settlement_date("台股", day), "stocks": {}, "idx": {}, "fut": {}, "night": None, "us": {}, "us_history": {}, "quotes": {}, "events": [], "models": {}, "tapes": {}}
        broken: list[str] = []
        files = {name: pa.CompressedOutputStream(pa.OSFile(str(out / f"{name}.zst"), "wb"), "zstd") for name in ("trades", "books")}
        at = dict.fromkeys(files, 0)
        try:
            with ThreadPoolExecutor(THREADS) as pool:
                running = [pool.submit(piece) for piece in work]
                try:
                    for done, future in enumerate(as_completed(running), 1):
                        self._add(future.result(), doc, broken, files, at)
                        self.progress(done, len(work))
                except BaseException:
                    for future in running:
                        future.cancel()
                    raise
        finally:
            for file in files.values():
                file.close()
        if len(broken) * 2 >= len(stocks):
            raise DayLeftOut(f"{len(broken)}／{len(stocks)} 檔股票的五檔有缺")
        doc["stocks"] = {code: doc["stocks"][code] for code in stocks if code in doc["stocks"]}
        doc["us"] = {code: doc["us"][code] for code in us}
        (out / "day.json.zst").write_bytes(pa.Codec("zstd").compress(json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), asbytes=True))
        return {"codes": list(doc["stocks"]), "us": us, "broken": sorted(broken)}

    @staticmethod
    def _add(piece: _Piece, doc: dict[str, Any], broken: list[str], files: dict[str, Any], at: dict[str, int]) -> None:
        if piece.broken:
            broken.extend(piece.doc["stocks"])
            return
        for key, value in piece.doc.items():
            if isinstance(doc[key], dict) and isinstance(value, dict):
                doc[key].update(value)
            else:
                doc[key] = value
        if piece.tape:
            code, *parts = piece.tape
            doc["tapes"][code] = []
            for name, part in zip(files, parts):
                files[name].write(part)
                doc["tapes"][code] += [at[name], len(part) // 4]
                at[name] += len(part) // 4

    # ------------------------------------------------------------------ the pieces
    def _stock(self, day: str, midnight: int, code: str, earlier: str | None) -> _Piece:
        facts, trades, book_rows, book_times, print_times = _tape([self._columns(self.taiwan, "STK", code, day, "DAY", PRINTS)], midnight, 5, 150)
        summary = self._state(self.taiwan, "STK", code, day, "DAY").get("summary") or {}
        before = _minutes(self._state(self.taiwan, "STK", code, earlier, "DAY")) if earlier else []
        facts |= {"reference_price": _comparison(summary), "limit_up": summary.get("limit_up"), "limit_down": summary.get("limit_down"), "baseline": {row[0]: row[5] for row in before}}
        return _Piece(doc={"stocks": {code: facts}}, tape=(code, trades, book_rows), broken=not books.whole(book_times, print_times))

    def _index_quotes(self, day: str, midnight: int) -> _Piece:
        piece = _Piece(doc={"idx": {}, "quotes": {}})
        for code in self.taiwan.list_codes(day, "IDX"):
            reference = _comparison(self._state(self.taiwan, "IDX", code, day, "DAY").get("summary") or {})
            rows = _quotes(self._columns(self.taiwan, "IDX", code, day, "DAY", QUOTES), midnight, True) if reference else []
            if rows:
                piece.doc["idx"][code], piece.doc["quotes"][code] = {"reference_price": reference}, rows
        return piece

    def _futures(self, day: str, midnight: int) -> _Piece:
        summary = self._state(self.taiwan, "FUT", TXF, day, "DAY").get("summary") or {}
        rows = _quotes(self._columns(self.taiwan, "FUT", TXF, day, "DAY", QUOTES), midnight, False) if _comparison(summary) else []
        if not rows:
            return _Piece()
        # The night that ran into this day, None when it was not recorded.
        opened = session_windows("shioaji", "FUT", day, "NIGHT")[0][2]
        minutes = _minutes(self._state(self.taiwan, "FUT", TXF, opened, "NIGHT"))
        night = {"trading_date": opened, "minutes": minutes} if minutes else None
        return _Piece(doc={"fut": {TXF: {"reference_price": _comparison(summary), "limit_up": summary.get("limit_up"), "limit_down": summary.get("limit_down")}}, "quotes": {TXF: rows}, "night": night})

    def _us_stock(self, day: str, midnight: int, code: str) -> _Piece:
        hours = UsHours.of(day)
        low, high = ((midnight + minute * 60_000) * 1_000_000 for minute in (hours.first, END))
        facts, trades, book_rows, _books, _prints = _tape([self._columns(self.us, "US", code, name, "FULL", PRINTS, low=low, high=high) for name in hours.dates], midnight, 10, 500)
        held = self._state(self.us, "US", code, hours.dates[0], "FULL")
        history = {hours.dates[0]: [row for row in _minutes(held) if row[0] < hours.first + hours.shift]}
        if hours.regular != hours.dates[0]:
            history[hours.regular] = _minutes(self._state(self.us, "US", code, hours.regular, "FULL"))
        # From New York's midnight on it is the next date's product, measured from that date's own reference.
        later = self._state(self.us, "US", code, hours.dates[1], "FULL").get("summary") or {} if len(hours.dates) > 1 else {}
        facts |= {"reference_price": _comparison(held.get("summary") or {}), "next_reference_price": _comparison(later), "baseline": self._us_baseline(code, hours),
                  "day_bar": self._us_day_bar(code, hours, midnight, held)}
        return _Piece(doc={"us": {code: facts}, "us_history": {code: history}}, tape=(code, trades, book_rows))

    def _us_day_bar(self, code: str, hours: UsHours, midnight: int, held: dict[str, Any]) -> list[Any] | None:
        """[open, high, low, close, volume] of the first US date's regular session as they stood when 台股 opened: its last
        complete quote, else its minutes (kbar_store.rs `daily_bar`). None on a date without one, a Sunday evening's."""
        close = held.get("regular_close")
        at = lambda minute: (midnight + (minute - hours.shift) * 60_000) * 1_000_000
        # The quotes after the close settle the day; they are few, the regular session's a hundred times as many.
        for low, high in ((at(close), midnight * 1_000_000 + OPEN * 60_000 * 1_000_000), (at(US_REGULAR_OPEN), at(close))) if close else ():
            table = self._columns(self.us, "US", code, hours.dates[0], "FULL", QUOTES, low=low, high=high)
            if table is None:
                continue
            payload = payload_of(table)
            whole = np.flatnonzero((kinds(payload) == "quote") & np.all([field(payload, name) > 0 for name in ("current", "open", "high", "low")], axis=0))
            if len(whole):
                *prices, volume = (float(field(payload, name)[whole[-1]]) for name in ("open", "high", "low", "current", "total_volume"))
                return [*(round(price) for price in prices), volume]
        rows = [row for row in _minutes(held) if close and US_REGULAR_OPEN <= row[0] < close and row[8]]
        return [rows[0][1], max(row[2] for row in rows), min(row[3] for row in rows), rows[-1][4], sum(row[5] or 0 for row in rows)] if rows else None

    def _us_close(self, day: str) -> int | None:
        """The minute a US date's regular session closed (exclusive), as Rust B stored it with the date's partitions: which
        days close early is Market Runtime's to say (config/market_holidays.py). None when nothing of the date is stored."""
        for code in self.us.list_codes(day, "US"):
            if state := self._state(self.us, "US", code, day, "FULL"):
                if not state.get("regular_close"):
                    raise ValueError(f"{code} of {day} was stored without its regular close: analysis_runtime --pack-history --refold")
                return int(state["regular_close"])
        return None

    def _us_baseline(self, code: str, hours: UsHours) -> dict[int, float]:
        """The volume of each Taipei minute's US minute one US trading date earlier, by the Taipei minute (量變)."""
        out: dict[int, float] = {}
        evening = date.fromisoformat(hours.dates[0])
        for own, first, last in ((evening, hours.first, 1440 - hours.shift), (evening + timedelta(days=1), 1440 - hours.shift, END)):
            for back in range(1, 5):
                volumes = {row[0]: row[5] for row in _minutes(self._state(self.us, "US", code, (own - timedelta(days=back)).isoformat(), "FULL"))}
                found = {minute: volumes[(minute + hours.shift) % 1440] for minute in range(first, last) if (minute + hours.shift) % 1440 in volumes}
                if found:
                    out |= found
                    break
        return out

    def _events(self, day: str, midnight: int, stocks: set[str]) -> _Piece:
        """The day's rule events, and the model's probabilities: those the events carry and, of a day Rust B kept them of,
        each stock's of every minute (prediction_log.rs). Each has the ms it became known: an event the latest of when it
        was triggered, when it was written and when the model spoke, so nothing shows before its time."""
        path = self.analysis_events / f"{day}.jsonl"
        rows: list[list[Any]] = []
        models: dict[str, list[list[Any]]] = {}
        versions: set[str] = set()
        for line in path.read_bytes().splitlines() if path.exists() else []:
            event = json.loads(line)
            if event.get("market") != "STK" or event.get("trading_date") != day or event.get("code") not in stocks:
                continue
            said = {key: p for key, p in (event.get("model_predictions") or {}).items() if p.get("probability") is not None}
            made = max((int(p["asof"]) for p in said.values() if p.get("asof")), default=0)
            at = max(int(event.get("triggered_at_ns") or 0), int(event.get("as_of_ns") or 0), made) // 1_000_000 - midnight
            rows.append([at, {key: event.get(key) for key in EVENT_FIELDS} | {"model_predictions": {key: {"probability": round(p["probability"], 4)} for key, p in said.items()}}])
            if said and made:
                versions.update(str(p["model_version"]) for p in said.values())
                models.setdefault(event["code"], []).append([at, made // 1_000_000 - midnight, {key: [round(p["probability"], 4), p["model_id"], p["model_version"], p["test_only"]] for key, p in said.items()}])
        for code, at, said in self._minute_predictions(day, midnight, stocks):
            versions.update(str(version) for _probability, _id, version, _test_only in said.values())
            models.setdefault(code, []).append([at, at, said])
        if any(_trained_after_open(version, day) for version in versions):
            models = {}
            for _at, event in rows:
                event["model_predictions"] = {}
        rows.sort(key=lambda row: row[0])
        for found in models.values():
            found.sort(key=lambda row: row[0])
        return _Piece(doc={"events": rows, "models": models})

    def _minute_predictions(self, day: str, midnight: int, stocks: set[str]) -> Iterator[tuple[str, int, dict[str, list[Any]]]]:
        path = self.analysis_events / "predictions" / f"{day}.jsonl"
        models: dict[str, list[Any]] = {}
        for line in path.read_bytes().splitlines() if path.exists() else []:
            row = json.loads(line)
            if "models" in row:
                models = row["models"]
            elif row["code"] in stocks and "market" not in row:   # a market is named only when it is not 台股's day
                yield row["code"], int(row["asof"]) // 1_000_000 - midnight, {slot: [probability, *models[slot]] for slot, probability in row["p"].items()}


def _trained_after_open(version: str, day: str) -> bool:
    """A run's name carries when it was trained (UTC): one trained after the day opened may have learnt from it. A name
    that does not say counts as one."""
    found = re.search(r"\d{8}T\d{6}Z", version)
    opened = datetime.fromisoformat(f"{day}T09:00:00").replace(tzinfo=TAIPEI)
    return not found or datetime.strptime(found.group(), "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc) >= opened
