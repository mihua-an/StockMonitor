"""A subscribed futures contract's last trading day is stated to Market Runtime from the contract table.

2026-12-16 was TXFL6's last trading day: TAIFEX trades the expiring month's day session only to 13:30, but the session
contract (config/trading_sessions.json) runs FUT DAY to 13:45, so Rust B finalized 13:31-13:45 as no-trade minutes and
the trend ran flat to 13:45. The provider states each subscribed contract's delivery date as a Reference
(`last_trading_day`) of the trading date it trades; A and B read the shorter DAY session from it.
"""
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

from service.market.reference.futures_contracts import FuturesMonth, FuturesTable
from service.market.shioaji import session as module
from tests.support.shioaji_session import Clock, Sink, frozen


def _month(code, symbol, delivery_month, delivery_date, category="TXF"):
    return FuturesMonth(code=code, symbol=symbol, category=category, name=symbol, underlying_code="", unit=200,
                        delivery_month=delivery_month, delivery_date=delivery_date)


TABLE = FuturesTable([
    _month("TXFL6", "TXF202612", "202612", "2026-12-16"),
    _month("TXFA7", "TXF202701", "202701", "2027-01-20"),
])


def _broker(monkeypatch, at, keys):
    monkeypatch.setattr(module, "datetime", frozen(at))
    clock = Clock()
    monkeypatch.setattr(module.time, "monotonic", clock.monotonic)
    sink = Sink()
    broker = module.ShioajiBrokerService(event_sink=sink, credential_service=MagicMock())
    broker.subscription_manager.futures_table = lambda: TABLE
    broker._active_subscription_keys = set(keys)
    recovery = []
    broker._reference_publish_recovery = SimpleNamespace(
        open=False, failed=lambda trigger, detail=None: recovery.append(("failed", trigger)),
        finish=lambda outcome, detail=None: recovery.append((outcome, None)))
    return broker, sink, recovery, clock


def _stated(sink):
    return [(e.code, e.describes_trading_date, e.data) for e in sink.events if e.event_type == "reference"]


def test_the_expiring_month_states_its_last_trading_day_on_the_day_it_expires(monkeypatch):
    broker, sink, recovery, _clock = _broker(monkeypatch, datetime(2026, 12, 16, 9, 0),
                                             ["FUT:TXFR1:Quote", "FUT:TXF202701:Quote"])
    broker._refresh_futures_last_trading_days()
    assert _stated(sink) == [
        ("TXF202701", "2026-12-16", {"last_trading_day": "2027-01-20"}),
        ("TXFR1", "2026-12-16", {"last_trading_day": "2026-12-16"}),
    ]
    assert all(e.market == "FUT" and e.time_quality == "backend_clock" for e in sink.events)
    broker._refresh_futures_last_trading_days()
    assert len(sink.events) == 2, "accepted once per code and trading date"
    assert not [r for r in recovery if r[0] == "failed"]


def test_the_night_after_expiry_states_the_next_month(monkeypatch):
    # 15:00 opens trading date 12-17, whose front month is TXFA7.
    broker, sink, _recovery, _clock = _broker(monkeypatch, datetime(2026, 12, 16, 15, 1), ["FUT:TXFR1:Quote"])
    broker._refresh_futures_last_trading_days()
    assert _stated(sink) == [("TXFR1", "2026-12-17", {"last_trading_day": "2027-01-20"})]


def test_a_refused_statement_is_sent_again_later_and_recorded(monkeypatch):
    broker, sink, recovery, clock = _broker(monkeypatch, datetime(2026, 12, 16, 9, 0), ["FUT:TXFR1:Quote"])
    sink.verdict = (False, "partition sealed")
    broker._refresh_futures_last_trading_days()
    assert recovery == [("failed", "reference_publish_refused")]
    broker._refresh_futures_last_trading_days()
    assert len(sink.events) == 1, "not again before the retry interval"
    sink.verdict = (True, None)
    clock.t += broker.TXF_LIMITS_RETRY_S
    broker._refresh_futures_last_trading_days()
    assert len(sink.events) == 2 and recovery[-1] == ("succeeded", None)


def test_a_finished_trading_date_is_stated_once_and_is_no_failure(monkeypatch):
    # Saturday 2026-12-19: the session owner still names Friday, whose night and day are sealed. TXFR1 was stated again
    # every minute through the weekend, each refusal keeping the reference recovery open.
    broker, sink, recovery, clock = _broker(monkeypatch, datetime(2026, 12, 19, 9, 0), ["FUT:TXFR1:Quote"])
    broker._txf_trading_date = "2026-12-18"
    sink.verdict = (False, "PARTITION_CLOSED")
    broker._refresh_futures_last_trading_days()
    clock.t += broker.TXF_LIMITS_RETRY_S
    broker._refresh_futures_last_trading_days()
    assert _stated(sink) == [("TXFR1", "2026-12-18", {"last_trading_day": "2027-01-20"})]
    assert not [r for r in recovery if r[0] == "failed"]
    # The next trading date is stated as usual.
    broker._txf_trading_date = "2026-12-21"
    sink.verdict = (True, None)
    clock.t += broker.TXF_LIMITS_RETRY_S
    broker._refresh_futures_last_trading_days()
    assert [date for _code, date, _data in _stated(sink)] == ["2026-12-18", "2026-12-21"]


def test_a_code_missing_from_the_table_states_nothing(monkeypatch):
    broker, sink, recovery, _clock = _broker(monkeypatch, datetime(2026, 12, 16, 9, 0), ["FUT:CDF202612:Quote"])
    broker._refresh_futures_last_trading_days()
    assert sink.events == [] and recovery == []
