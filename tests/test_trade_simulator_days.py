"""交易模擬's recorded days (service/trade_simulator): what a day's files hold, which days qualify, and the ledger of them."""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow as pa
import pytest

from service.trade_simulator import books, days
from service.trade_simulator.day_file import AUCTION, DayBuilder, DayLeftOut, UsHours
from tests.historical_fixtures import event, write_partition

DAY, EVENING = "2026-12-23", "2026-12-22"
TAIPEI = ZoneInfo("Asia/Taipei")
MIDNIGHT = int(datetime.fromisoformat(DAY).replace(tzinfo=TAIPEI).timestamp()) * 10**9
OPEN_S = 9 * 3600


def minute(number: int, price: int, volume: float) -> dict:
    return {"minute": number, "open": price, "high": price, "low": price, "close": price, "volume": volume, "average": price, "amount": price / 10000 * volume, "quality": "TRADED"}


class Store:
    """The historical store's partitions, written the way the materializer writes them."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def put(self, source: str, market: str, code: str, day: str, session: str, rows: list[tuple[float, dict]], *, summary: dict | None = None, minutes: list[dict] | None = None, regular_close: int | None = 960, **manifest) -> None:
        path = self.root / f"source={source}" / f"market={market}" / f"trading_date={day}" / f"session={session}" / code
        lines = []
        for sequence, (second, payload) in enumerate(rows, 1):
            at = MIDNIGHT + round(second * 1000) * 10**6
            lines.append(json.dumps({**event(sequence, market=market, code=code, session=session, trading_date=day, exchange_ts_ns=at, payload=payload), "provider": source, "arrival_ns": at, "a_received_ns": at + 80 * 10**6}, separators=(",", ":")))
        write_partition(path, lines, **{"source": source, "market": market, "logical_code": code, "trading_date": day, "session": session, **manifest})
        state = {"summary": summary or {}, "minute_trend": {str(m["minute"]): m for m in minutes or []}, "bids": [], "asks": [], **({"regular_close": regular_close} if market == "US" and regular_close else {})}
        (path / "state.json").write_text(json.dumps({"schema": "session-state-v1", "trading_date": day, "session": session, "state": state}), encoding="utf-8")

    def stock(self, code: str, *, day: str = DAY, until: int = 13 * 3600 + 25 * 60, stops: float | None = None) -> None:
        """A book each half minute with a print right before the next; `stops`: no more books from then on."""
        rows: list[tuple[float, dict]] = [(OPEN_S, trade(1000000, 500, 1, auction=True))]
        for second in range(OPEN_S, until, 30):
            if stops is None or second < stops:
                rows.append((second + 0.1, book(995000, 1000000)))
            rows.append((second + 29.5, trade(1000000, 3, 1)))
        self.put("shioaji", "STK", code, day, "DAY", rows, summary={"reference_price": 990000, "limit_up": 1089000, "limit_down": 891000}, minutes=[minute(540, 1000000, 500)])

    def us(self, code: str = "US.TSM") -> None:
        for name, start in ((EVENING, OPEN_S), (DAY, 13 * 3600)):
            rows = [(start + i, payload) for i in range(3) for payload in (book(2000000, 2000100), trade(2000100, 10, 1))]
            hour = 1200 if name == EVENING else 0
            self.put("futu", "US", code, name, "FULL", rows, summary={"reference_price": 1990000}, minutes=[minute(hour, 2000000, 30), *([minute(600, 1995000, 900)] if name == EVENING else [])])


def trade(price: int, volume: float, side: int, **flags) -> dict:
    return {"kind": "trade", "price": price, "volume": volume, "side": side, **{"simtrade": False, "auction": False, "no_last_sale": False, "after_hours": False, **flags}}


def book(bid: int, ask: int, *, simtrade: bool = False) -> dict:
    return {"kind": "order_book", "bids": [{"price": bid, "volume": 20.0}], "asks": [{"price": ask, "volume": 30.0}], "simtrade": simtrade}


@pytest.fixture
def store(tmp_path: Path) -> Store:
    held = Store(tmp_path / "history")
    held.stock("2344")
    held.stock("2330")
    held.us()
    return held


def unpacked(folder: Path) -> tuple[dict, np.ndarray, np.ndarray]:
    read = lambda name: pa.CompressedInputStream(pa.OSFile(str(folder / name), "rb"), "zstd").read()
    return json.loads(read("day.json.zst")), *(np.frombuffer(read(name), "<i4") for name in ("trades.zst", "books.zst"))


def test_the_hours_of_a_day_in_new_york_follow_its_summer_time():
    winter, summer = UsHours.of(DAY), UsHours.of("2026-10-27")
    assert (winter.dates, winter.shift, winter.summer) == ((EVENING, DAY), 1200 - 540, False)
    assert (summer.dates, summer.shift, summer.summer) == (("2026-10-26", "2026-10-27"), 1260 - 540, True)
    # From 台指期's open; in summer 夜盤 opens before it, and the windows at 09:00 reach back to that.
    assert (winter.first, summer.first) == (8 * 60 + 45, 8 * 60)


def test_a_days_files_hold_every_print_and_the_books_in_their_order(store: Store, tmp_path: Path):
    out = tmp_path / "out"
    out.mkdir()
    kept = DayBuilder(store.root, tmp_path / "events").build(DAY, out)
    assert kept == {"codes": ["2330", "2344"], "us": ["US.TSM"], "broken": []}
    doc, trades, depths = unpacked(out)
    assert doc["us_dates"] == [EVENING, DAY] and doc["settles"] > DAY and doc["stocks"]["2344"]["limit_up"] == 1089000 and doc["stocks"]["2344"]["delay_ms"] == 80
    at, count, book_at, book_count = doc["tapes"]["2344"]
    prints, rows = trades[at:at + count].reshape(-1, 6), depths[book_at:book_at + book_count].reshape(-1, 22)
    assert prints[0].tolist() == [OPEN_S * 1000, 1000000, 500, 1, AUCTION, 0], "the opening match, before any book"
    assert prints[1].tolist() == [OPEN_S * 1000 + 29500, 1000000, 3, 1, 0, 1], "a print names the books before it"
    assert len(prints) == 1 + len(rows) and rows[0][:4].tolist() == [OPEN_S * 1000 + 100, 0, 995000, 20]
    assert len(trades[doc["tapes"]["US.TSM"][0]:][:doc["tapes"]["US.TSM"][1]]) == 6 * 6, "both US dates' hours of the day"
    assert [row[0] for row in doc["us_history"]["US.TSM"][EVENING]] == [600], "of the US date before 台股 opened"


def test_every_print_is_at_its_own_time_however_late_it_or_anything_else_arrived(store: Store, tmp_path: Path):
    # OpenD's 分時 row is stamped at its minute's end and arrives inside the minute; an old print is pushed again hours later.
    bar = {"kind": "minute_bar", "minute": 1201, "open": 0, "high": 0, "low": 0, "close": 2000000, "average": 0, "volume": 5.0, "amount": 0.0}
    rows = [(OPEN_S + 1, book(2000000, 2000100)), (OPEN_S + 60, bar), (OPEN_S + 10, trade(2000100, 10, 1)), (OPEN_S + 30, trade(2000200, 20, 1)), (OPEN_S + 90, trade(2000300, 30, 1)), (OPEN_S + 20, trade(2000000, 7, -1))]
    store.put("futu", "US", "US.TSM", EVENING, "FULL", rows, summary={"reference_price": 1990000}, minutes=[minute(1200, 2000000, 37)])
    doc, trades = built(store.root, tmp_path, DAY)
    at, count, *_ = doc["tapes"]["US.TSM"]
    assert [(row[0] // 1000 - OPEN_S, row[2]) for row in trades[at:at + count].reshape(-1, 6).tolist()][:4] == [(10, 10), (20, 7), (30, 20), (90, 30)]


def quote(price: int, total: float, volume: float = 0.0, **more) -> dict:
    return {"kind": "quote", "current": price, "open": price, "high": price, "low": price, "total_volume": total, "average": price, "total_amount": 0.0, "volume": volume, **more}


def test_a_futures_minute_is_its_prints_and_only_one_without_any_the_quotes(store: Store, tmp_path: Path):
    # A quote that traded nothing repeats a price: taken for a print it opened the minute; one kept in 0.4 s lost the low.
    ticks = [(0.1, quote(100, 9)), (0.2, quote(110, 12, 3)), (0.3, quote(90, 13, 1)), (0.35, quote(105, 15, 2)), (59.0, quote(106, 15)), (61.0, quote(106, 15)), (62.0, quote(107, 15))]
    store.put("shioaji", "FUT", "TXFR1", DAY, "DAY", [(OPEN_S + at, payload) for at, payload in ticks], summary={"reference_price": 100}, minutes=[minute(540, 105, 6)])
    doc, _ = built(store.root, tmp_path, DAY)
    assert [(row[0] - OPEN_S * 1000, row[1], row[5], row[8]) for row in doc["quotes"]["TXFR1"]] == [(200, 110, 12, 3), (300, 90, 13, 1), (350, 105, 15, 2), (61000, 106, 15, 0), (62000, 107, 15, 0)]


def test_a_us_minute_not_recorded_whole_did_trade_and_the_day_bar_is_the_brokers(store: Store, tmp_path: Path):
    def put(rows: list[tuple[float, dict]], minutes: list[dict]) -> dict:
        traded = [(OPEN_S + 1, trade(2000100, 10, 1))]
        store.put("futu", "US", "US.TSM", EVENING, "FULL", [*rows, *traded], summary={"reference_price": 1990000}, minutes=[*minutes, minute(1200, 2000000, 10)])
        out = tmp_path / f"out-{len(list(tmp_path.iterdir()))}"
        out.mkdir()
        DayBuilder(store.root, tmp_path / "events").build(DAY, out)
        return unpacked(out)[0]

    opening = {**minute(570, 1980000, 40), "quality": "PARTIAL"}
    carried = {**minute(571, 1980000, 0), "quality": "NO_TRADE_SYNTHETIC"}
    # 16:00 New York is 05:00 here. A quote settles the day after it; a later one without the day's range says nothing of it.
    settled = {"kind": "quote", "current": 1975000, "open": 1985000, "high": 2010000, "low": 1970000, "total_volume": 123456.0}
    during = [(5 * 3600 - 60, {**settled, "high": 2005000, "total_volume": 100.0})]
    doc = put([*during, (5 * 3600 + 240, settled), (5 * 3600 + 300, {**settled, "open": 0})], [opening, carried])
    assert [(row[0], row[8]) for row in doc["us_history"]["US.TSM"][EVENING]] == [(570, True), (571, False)]
    assert doc["us"]["US.TSM"]["day_bar"] == [1985000, 2010000, 1970000, 1975000, 123456.0]
    assert doc["us"]["US.TSM"]["next_reference_price"] == 1990000, "the next US date's own"
    # Nothing after the close: the last of the session. No quote at all: its minutes, the opening one too.
    assert put(during, [opening, carried])["us"]["US.TSM"]["day_bar"] == [1985000, 2005000, 1970000, 1975000, 100.0]
    assert put([], [opening, carried, minute(600, 1995000, 900)])["us"]["US.TSM"]["day_bar"] == [1980000, 1995000, 1980000, 1995000, 940]


def built(root: Path, tmp_path: Path, day: str) -> tuple[dict, np.ndarray]:
    out = tmp_path / f"out-{day}"
    out.mkdir()
    DayBuilder(root, tmp_path / "events").build(day, out)
    doc, trades, _depths = unpacked(out)
    return doc, trades


class DayStore(Store):
    """The same partitions on another day: the rows' seconds are counted from its own midnight."""

    def __init__(self, root: Path, day: str) -> None:
        super().__init__(root)
        self.day, self.shift = day, (datetime.fromisoformat(day) - datetime.fromisoformat(DAY)).days * 86400

    def put(self, source, market, code, day, session, rows, **more) -> None:
        super().put(source, market, code, day, session, [(second + self.shift, payload) for second, payload in rows], **more)

    def one_us_trade(self, evening: str, *, morning: str | None = None) -> None:
        """A US stock traded after 台股's open: in its evening's partition."""
        rows = [(OPEN_S + i, payload) for i in range(3) for payload in (book(2000000, 2000100), trade(2000100, 10, 1))]
        self.put("futu", "US", "US.TSM", evening, "FULL", rows, summary={"reference_price": 1990000}, minutes=[minute(1200, 2000000, 30)])
        if morning:
            self.put("futu", "US", "US.TSM", morning, "FULL", [(13 * 3600, trade(2000100, 10, 1))], minutes=[minute(0, 2000000, 10)])


def test_the_us_day_shown_is_the_last_trading_day_and_closes_when_it_did(tmp_path: Path):
    # 11-27 in Taipei: the evening before is Thanksgiving's, whose 日盤 is Wednesday's.
    thanksgiving = DayStore(tmp_path / "thanksgiving", "2026-11-27")
    thanksgiving.stock("2344", day="2026-11-27")
    thanksgiving.one_us_trade("2026-11-26", morning="2026-11-27")
    thanksgiving.put("futu", "US", "US.TSM", "2026-11-25", "FULL", [], minutes=[minute(600, 1950000, 500)])
    doc, _ = built(thanksgiving.root, tmp_path, "2026-11-27")
    assert doc["us_regular"] == "2026-11-25" and [row[0] for row in doc["us_history"]["US.TSM"]["2026-11-25"]] == [600]
    # The Monday after: Friday 11-27, which closed at 13:00 New York as Rust B wrote it.
    monday = DayStore(tmp_path / "monday", "2026-11-30")
    monday.stock("2344", day="2026-11-30")
    monday.one_us_trade("2026-11-29", morning="2026-11-30")
    monday.put("futu", "US", "US.TSM", "2026-11-27", "FULL", [], minutes=[minute(779, 1950000, 500), minute(959, 1970000, 5)], regular_close=780)
    doc, _ = built(monday.root, tmp_path, "2026-11-30")
    assert (doc["us_regular"], doc["us_closes"]) == ("2026-11-27", {"2026-11-29": 960, "2026-11-27": 780})
    # A partition from before the close was stored is named, not guessed at.
    monday.put("futu", "US", "US.TSM", "2026-11-27", "FULL", [], minutes=[minute(779, 1950000, 500)], regular_close=None)
    with pytest.raises(ValueError, match="--refold"):
        DayBuilder(monday.root, tmp_path / "events").build("2026-11-30", tmp_path / "out-2026-11-30")


def test_the_night_before_is_the_calendars_however_long_ago_and_never_an_older_one(tmp_path: Path):
    # 10-27 follows a typhoon day, a weekend and a holiday: its night opened on 10-22.
    held = DayStore(tmp_path / "typhoon", "2026-10-27")
    held.stock("2344", day="2026-10-27")
    held.one_us_trade("2026-10-26", morning="2026-10-27")
    quote = {"kind": "quote", "current": 230000000, "open": 230000000, "high": 230000000, "low": 230000000, "total_volume": 5, "average": 230000000, "total_amount": 1}
    held.put("shioaji", "FUT", "TXFR1", "2026-10-27", "DAY", [(OPEN_S, quote)], summary={"reference_price": 229000000})
    held.put("shioaji", "FUT", "TXFR1", "2026-10-22", "NIGHT", [], minutes=[minute(900, 229500000, 50)])
    assert built(held.root, tmp_path, "2026-10-27")[0]["night"]["trading_date"] == "2026-10-22"
    # The night before was not recorded: an older one is not shown in its place.
    other = DayStore(tmp_path / "missed", DAY)
    other.stock("2344")
    other.us()
    other.put("shioaji", "FUT", "TXFR1", DAY, "DAY", [(OPEN_S, quote)], summary={"reference_price": 229000000})
    other.put("shioaji", "FUT", "TXFR1", "2026-12-21", "NIGHT", [], minutes=[minute(900, 229500000, 50)])
    doc, _ = built(other.root, tmp_path, DAY)
    assert doc["fut"] and doc["night"] is None


def test_a_day_holds_the_delayed_closing_match_and_the_us_minutes_up_to_it(store: Store, tmp_path: Path):
    late = [(OPEN_S, trade(1000000, 500, 1, auction=True)), (OPEN_S + 0.1, book(995000, 1000000)), (13 * 3600 + 33 * 60, trade(990000, 40, -1, auction=True)), (14 * 3600 + 30 * 60, trade(990000, 9, 0, after_hours=True))]
    store.put("shioaji", "STK", "4951", DAY, "DAY", late, summary={"reference_price": 990000}, minutes=[minute(540, 1000000, 500)])
    store.put("futu", "US", "US.TSM", DAY, "FULL", [(13 * 3600 + 33 * 60 + 59, trade(2000100, 10, 1)), (13 * 3600 + 34 * 60, trade(2000100, 10, 1))], minutes=[minute(0, 2000000, 30)])
    doc, trades = built(store.root, tmp_path, DAY)
    times = lambda code: trades[doc["tapes"][code][0]:][:doc["tapes"][code][1]].reshape(-1, 6)[:, 0].tolist()
    assert times("4951")[-1] == (13 * 60 + 33) * 60_000 and times("US.TSM")[-1] == ((13 * 60 + 33) * 60 + 59) * 1000


def test_a_day_without_us_trades_or_with_most_books_broken_is_left_out_and_a_broken_stock_too(store: Store, tmp_path: Path):
    out = tmp_path / "out"
    out.mkdir()
    store.stock("2408", stops=OPEN_S + 3600)
    kept = DayBuilder(store.root, tmp_path / "events").build(DAY, out)
    assert kept["broken"] == ["2408"] and "2408" not in kept["codes"]
    store.stock("2301", stops=OPEN_S + 3600)
    with pytest.raises(DayLeftOut, match="2／4 檔股票的五檔有缺"):
        DayBuilder(store.root, tmp_path / "events").build(DAY, out)
    alone = Store(tmp_path / "alone")
    alone.stock("2344")
    with pytest.raises(DayLeftOut, match="沒有美股成交"):
        DayBuilder(alone.root, tmp_path / "events").build(DAY, out)


def test_books_are_whole_when_no_trade_waits_for_the_next_one():
    second = 1000
    steady = np.arange(books.OPEN_MS, books.CONTINUOUS_END_MS, 60 * second)
    assert books.whole(steady, steady + 59_900) and books.whole(steady, np.empty(0)), "a quiet stock is a whole one"
    assert not books.whole(np.empty(0), steady) and not books.whole(steady[5:], steady)
    assert not books.whole(np.delete(steady, slice(30, 40)), steady + 59_900), "ten minutes of books lost while it traded"


def test_a_probability_shows_no_earlier_than_it_was_made_and_a_model_trained_later_shows_nothing(store: Store, tmp_path: Path):
    events = tmp_path / "events"
    events.mkdir()
    second = lambda value: MIDNIGHT + (OPEN_S + value) * 10**9
    def line(version: str) -> str:
        return json.dumps({"event_id": f"e:{DAY}", "market": "STK", "trading_date": DAY, "code": "2344", "label": "1分急拉", "triggered_at_ns": second(60), "as_of_ns": second(61),
                           "model_predictions": {"5m_up": {"probability": 0.61234, "asof": second(63), "model_id": "m", "model_version": version, "test_only": False}, "3m_up": {"probability": None}}})
    for version, models in (("run-20261220T100000Z-aa", ["2344"]), ("run-20261224T100000Z-aa", []), ("unnamed", [])):
        (events / f"{DAY}.jsonl").write_text(line(version) + "\n", encoding="utf-8")
        out = tmp_path / version
        out.mkdir()
        DayBuilder(store.root, events).build(DAY, out)
        doc = unpacked(out)[0]
        assert doc["events"][0][0] == (OPEN_S + 63) * 1000, "the event is known once the model spoke with it"
        assert list(doc["models"]) == models and (doc["events"][0][1]["model_predictions"] == {}) == (not models)


def test_a_day_whose_probabilities_were_kept_shows_every_minutes(store: Store, tmp_path: Path):
    kept = tmp_path / "events" / "predictions"
    kept.mkdir(parents=True)
    second = lambda value: MIDNIGHT + (OPEN_S + value) * 10**9
    rows = [{"models": {"5m_up": ["m", "run-20261220T100000Z-aa", False]}}, {"code": "2344", "asof": second(1), "p": {"5m_up": 0.61}}, {"code": "2344", "asof": second(61), "p": {"5m_up": 0.44}},
            {"code": "9999", "asof": second(1), "p": {"5m_up": 0.5}}, {"code": "TXFR1", "asof": second(1), "p": {"5m_up": 0.5}, "source": "shioaji", "market": "FUT", "session": "DAY"}]
    (kept / f"{DAY}.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    out = tmp_path / "out"
    out.mkdir()
    DayBuilder(store.root, tmp_path / "events").build(DAY, out)
    at = lambda value: (OPEN_S + value) * 1000
    assert unpacked(out)[0]["models"] == {"2344": [[at(1), at(1), {"5m_up": [0.61, "m", "run-20261220T100000Z-aa", False]}], [at(61), at(61), {"5m_up": [0.44, "m", "run-20261220T100000Z-aa", False]}]]}


def check(store: Store, tmp_path: Path, **options) -> dict:
    return days.DayCheck(tmp_path / "sim", store.root, tmp_path / "events", **{"today": "2026-12-28", **options}).run()


def test_the_check_makes_each_day_once_and_again_when_it_was_stored_again(store: Store, tmp_path: Path):
    assert check(store, tmp_path)["ready"] == [DAY]
    root = tmp_path / "sim"
    assert list(days.ready_days(root)) == [DAY] and days.day_file(root, DAY, "trades.zst").is_file()
    assert days.day_file(root, DAY, "../days.json") is None and days.day_file(root, "2026-12-22", "trades.zst") is None
    assert not any(check(store, tmp_path)[state] for state in ("ready", "left_out", "failed")), "nothing was stored since"
    store.stock("2408")
    assert check(store, tmp_path)["ready"] == [DAY] and "2408" in days.ready_days(root)[DAY]["codes"]
    # The raw days are pruned: what was made of them stays.
    for path in (store.root / "source=shioaji").rglob("manifest.json"):
        path.unlink()
    assert not check(store, tmp_path)["ready"] and list(days.ready_days(root)) == [DAY]


def test_a_day_of_an_older_format_is_not_drawn_until_it_is_made_again(store: Store, tmp_path: Path, monkeypatch):
    assert check(store, tmp_path)["ready"] == [DAY]
    root = tmp_path / "sim"
    monkeypatch.setattr(days, "FORMAT", days.FORMAT + 1)
    assert not days.ready_days(root) and days.day_file(root, DAY, "trades.zst") is None, "an engine of today's cannot read it"
    # Ended after the first day: the ledger still names the older format, so Health goes on with the check.
    kept = days.DayCheck._write
    monkeypatch.setattr(days.DayCheck, "_write", lambda self, ledger, report: (kept(self, ledger, report), (_ for _ in ()).throw(KeyboardInterrupt())))
    with pytest.raises(KeyboardInterrupt):
        check(store, tmp_path)
    assert list(days.ready_days(root)) == [DAY] and days.read_ledger(root)["format"] == days.FORMAT - 1
    monkeypatch.setattr(days.DayCheck, "_write", kept)
    assert not check(store, tmp_path)["ready"] and days.read_ledger(root)["format"] == days.FORMAT


def test_a_day_waits_for_its_us_date_and_for_the_quiet_hours_to_end(store: Store, tmp_path: Path):
    for path in (store.root / "source=futu").rglob(f"trading_date={DAY}/**/manifest.json"):
        path.unlink()
    assert check(store, tmp_path, today="2026-12-24")["waiting"] == [DAY]
    assert check(store, tmp_path, today="2026-12-24", may_run=lambda: False)["waiting"] == [DAY]
    assert check(store, tmp_path, today="2026-12-28", may_run=lambda: False)["unfinished"] == [DAY]
    assert check(store, tmp_path, today="2026-12-28")["ready"] == [DAY], "a US date that never came is not waited for for ever"


def test_a_day_that_cannot_be_made_is_kept_as_failed_and_tried_again(store: Store, tmp_path: Path, monkeypatch, caplog):
    broken = {"now": True}
    build = DayBuilder.build
    monkeypatch.setattr(DayBuilder, "build", lambda self, day, out: (_ for _ in ()).throw(OSError("disk")) if broken["now"] else build(self, day, out))
    assert check(store, tmp_path)["failed"] == [DAY]
    assert days.read_ledger(tmp_path / "sim")["days"][DAY]["reason"] == "OSError: disk" and "making the trade simulator's day" in caplog.text
    assert not list((tmp_path / "sim").glob(".making-*"))
    broken["now"] = False
    assert check(store, tmp_path)["ready"] == [DAY]


def test_a_damaged_ledger_is_never_taken_for_an_empty_one(tmp_path: Path):
    (tmp_path / "days.json").write_text("{", encoding="utf-8")
    with pytest.raises(days.LedgerDamaged):
        days.ready_days(tmp_path)
