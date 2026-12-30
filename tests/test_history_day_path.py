"""帳務 最賺／最賠's chart reads one stock's price through one day (/api/history/day-path): the materialized session, else
the K-bar store's finest bars, else no points."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pandas as pd
import pytest

from service.market.history import history_replay_service
from service.market.history.history_replay_service import HistoryReplayService
from service.market.lifecycle.calendar import MarketSessionCalendar


def _service(repository_provider):
    return HistoryReplayService(repository_provider, previous_trading_day=lambda day: MarketSessionCalendar().previous_trading_date(day)[0])


def _repo(minutes, prev_close):
    frame = pd.DataFrame([{"minute_timestamp": pd.Timestamp(stamp), "price": price} for stamp, price in minutes])

    def load(*, market, trading_date, logical_code, session):
        assert (market, logical_code, session) == ("STK", "2330", "DAY")
        return frame

    return SimpleNamespace(minute_trend_store=SimpleNamespace(load_date=load),
                           session_summary_store=SimpleNamespace(load_any_contract=lambda **_: {"prev_close": prev_close}))


@pytest.fixture()
def kbars(tmp_path, monkeypatch):
    path = tmp_path / "source=shioaji/market=STK/2330.json"
    path.parent.mkdir(parents=True)
    bar = lambda minute, close: [minute, close, close + 1, close - 1, close, 5.0]
    path.write_text(json.dumps({"schema": "kbar-code-v2", "source": "shioaji", "market": "STK", "code": "2330", "sessions": {"DAY": {
        "daily": {"2026-12-18": [1, 1, 1, 98.0, 1], "2026-12-21": [1, 1, 1, 103.0, 1], "2026-12-23": [1, 1, 1, 105.0, 1]},
        "intraday": {"2026-12-21": {"60": [bar(540, 103)], "15": [bar(540, 101), bar(555, 103)], "5": []} | {"5": [bar(540, 100), bar(545, 102)]},
                     "2026-12-23": {"1": [bar(540, 104)]}}}}}), encoding="utf-8")
    monkeypatch.setattr(history_replay_service, "process_kbar_root", lambda: tmp_path)


def test_a_materialized_day_is_its_own_minutes_and_reference(kbars):
    service = _service(lambda: _repo([("2026-12-21 09:00", 110), ("2026-12-21 13:30", 112)], 108))
    assert service.get_day_path("2026-12-21", "2330") == {
        "date": "2026-12-21", "code": "2330", "prev_close": 108.0,
        "points": [{"time": "09:00", "price": 110.0}, {"time": "13:30", "price": 112.0}]}


def test_a_day_only_the_k_bar_store_holds_is_its_finest_bars_from_the_previous_trading_days_close(kbars):
    service = _service(lambda: _repo([], None))
    answer = service.get_day_path("2026-12-21", "2330")      # a Monday: the trading day before it is Friday the 18th
    assert answer["points"] == [{"time": "09:00", "price": 100}, {"time": "09:05", "price": 102}] and answer["prev_close"] == 98.0


def test_a_previous_day_not_held_leaves_the_reference_unknown_rather_than_an_older_close(kbars):
    answer = _service(lambda: None).get_day_path("2026-12-23", "2330")       # the 22nd is not held
    assert answer["points"] == [{"time": "09:00", "price": 104}] and answer["prev_close"] is None


def test_a_day_held_nowhere_has_no_points(kbars):
    assert _service(lambda: _repo([], None)).get_day_path("2026-12-15", "2330")["points"] == []


@pytest.mark.parametrize("date, code", [("2026/12/21", "2330"), ("2026-12-21", ""), ("2026-12-21", "../x")])
def test_a_malformed_request_is_refused(kbars, date, code):
    with pytest.raises(ValueError):
        _service(lambda: None).get_day_path(date, code)
