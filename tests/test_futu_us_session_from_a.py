"""The Futu provider judges whether US data should be arriving by Market Runtime's US session (decisions.md: Futu
美股時段讀 A，讀不到不判斷), never by a fixed 20:00 window of its own.

A tells the provider ``session.current`` on its adapter-control connection (on registration, and again whenever the US
session moves). A half day (2026-11-27) closes its after-hours at 17:00: from then a silent lane is idle, not stale.
While A has not told the session, nothing is judged against it, and that is recorded once when it begins and once when
it ends -- not on every status read.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from types import SimpleNamespace

import pytest

import service.market.futu.service as futu_service
from service.market.shared.adapter_control import AdapterControlConnection

# What A says (native/market_runtime/src/us_session.rs, its tests pin these phases): 2026-11-24 is a whole day,
# 2026-11-27 the half day after Thanksgiving.
WHOLE_DAY_REGULAR = {"trading_date": "2026-11-24", "phase": "regular", "market_day": "whole"}
WHOLE_DAY_EVENING = {"trading_date": "2026-11-25", "phase": "overnight", "market_day": "whole"}
HALF_DAY_AFTER_13 = {"trading_date": "2026-11-27", "phase": "after", "market_day": "half"}       # 14:00
HALF_DAY_AFTER_17 = {"trading_date": "2026-11-27", "phase": "closed", "market_day": "half"}      # 17:30


@pytest.fixture()
def futu(tmp_path, monkeypatch):
    """One US code planned and confirmed, whose lanes last delivered long before every staleness budget."""
    monkeypatch.setenv("FUTU_MARKET_DB", str(tmp_path / "futu.db"))
    monkeypatch.setenv("FUTU_SECURITY_MASTER_FILE", str(tmp_path / "master.csv"))
    service = futu_service.FutuMarketService()
    service._opend.connected = True
    service._thread = SimpleNamespace(is_alive=lambda: True)
    manager = service.subscription_manager
    manager.replace_plan([{"market": "US", "code": "US.AAPL", "kinds": ["quote", "trade"]}])
    long_ago = time.monotonic() - futu_service.WATCH_SILENT_SECONDS - 60
    for lane in manager.subscription_plan("US.AAPL").watchlist_lanes:
        manager.confirmed_pairs.add(("US.AAPL", lane))
        manager.subscription_started_at[("US.AAPL", lane)] = long_ago
        service._lane_last_event_monotonic[("US.AAPL", lane)] = long_ago
        service._lane_last_event_at[("US.AAPL", lane)] = "2026-11-24T14:00:00Z"
    return service


def _a_says(service, us):
    service.event_sink.us_session = lambda: (dict(us), None)


def _states(status):
    return {row["state"] for row in status["lane_freshness"]}


def test_a_whole_day_is_judged_by_a_s_session(futu):
    _a_says(futu, WHOLE_DAY_REGULAR)
    status = futu.read_status()
    assert _states(status) == {"STALE"}, "A says the regular session trades: a lane silent that long is stale"
    assert status["stale_watch_codes"] == ["US.AAPL"]
    assert status["readiness"]["state"] != "MARKET_CLOSED"
    _a_says(futu, WHOLE_DAY_EVENING)
    assert _states(futu.read_status()) == {"STALE"}, "the overnight session trades too"


def test_the_half_day_after_17_00_is_closed_not_stale(futu):
    _a_says(futu, HALF_DAY_AFTER_13)
    assert _states(futu.read_status()) == {"STALE"}, "13:00-17:00 on a half day is after-hours: still judged"
    _a_says(futu, HALF_DAY_AFTER_17)
    status = futu.read_status()
    assert _states(status) == {"IDLE"}, "after 17:00 on a half day nothing trades: silence is correct"
    assert not any(row["stale"] for row in status["lane_freshness"])
    assert status["stale_watch_codes"] == []
    assert status["readiness"]["state"] == "MARKET_CLOSED"


def test_without_a_s_session_nothing_is_judged_and_it_is_recorded_once(futu, caplog):
    futu.event_sink.us_session = lambda: (None, "A_NOT_CONNECTED")
    caplog.set_level(logging.INFO, logger=futu_service.__name__)
    for _ in range(3):
        status = futu.read_status()
        assert _states(status) == {"SESSION_UNKNOWN"}, "neither stale nor idle: not judged"
        assert not any(row["stale"] for row in status["lane_freshness"])
        assert {row["expected_active"] for row in status["lane_freshness"]} == {None}
        assert status["stale_watch_codes"] == []
        assert status["readiness"]["state"] != "MARKET_CLOSED", "closed only by A's word"
    began = [r for r in caplog.records if "Futu US session unknown" in r.getMessage()]
    assert len(began) == 1 and "A_NOT_CONNECTED" in began[0].getMessage() and began[0].levelno == logging.WARNING

    _a_says(futu, WHOLE_DAY_REGULAR)
    futu.read_status()
    futu.read_status()
    ended = [r for r in caplog.records if "Futu US session known again" in r.getMessage()]
    assert len(ended) == 1
    assert _states(futu.read_status()) == {"STALE"}


def test_a_lane_that_delivers_is_healthy_even_while_a_s_session_is_unknown(futu):
    futu.event_sink.us_session = lambda: (None, "A_NOT_CONNECTED")
    now = time.monotonic()
    for lane in futu.subscription_manager.subscription_plan("US.AAPL").watchlist_lanes:
        futu._lane_last_event_monotonic[("US.AAPL", lane)] = now
    assert _states(futu.read_status()) == {"HEALTHY"}, "arriving data proves its own session"


def test_crypto_trades_around_the_clock_whatever_a_says(futu):
    futu.event_sink.us_session = lambda: (None, "A_NOT_CONNECTED")
    futu.subscription_manager.replace_plan([{"market": "CC", "code": "CC.BTCUSD", "kinds": ["quote"]}])
    rows = futu.read_status()["lane_freshness"]
    assert rows and {row["code"] for row in rows} == {"CC.BTCUSD"}
    assert all(row["expected_active"] is True for row in rows)


class _ScriptedSocket:
    """A control connection that answers the registration, then hands out `messages` one per recv, then is lost."""

    def __init__(self, messages, seen):
        self._messages = [json.dumps({"type": "adapter.registered", "payload": {}})] + [json.dumps(m) for m in messages]
        self._seen = seen

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def send(self, _raw):
        pass

    def recv(self, timeout=None):
        if not self._messages:
            raise ConnectionError("control lost")
        raw = self._messages.pop(0)
        self._seen.append(raw)
        return raw


def test_the_control_connection_keeps_a_s_us_session_and_forgets_it_when_lost(monkeypatch):
    import websockets.sync.client as ws_client

    stop = threading.Event()
    observed = []
    control = AdapterControlConnection(
        source="futu", max_subscriptions=10, kinds=None,
        replace_subscriptions=lambda items, generation: {"subscribed": []},
        report_subscriptions=lambda: {"subscribed": []},
        url=lambda: "ws://127.0.0.1:1", auth_headers=lambda: {}, on_transport_error=lambda _m: stop.set())
    assert control.us_session() == (None, "A_NOT_CONNECTED")
    seen: list[str] = []
    messages = [{"type": "session.current", "payload": {"us": HALF_DAY_AFTER_13}},
                {"type": "session.current", "payload": {"us": None}}]

    def connect(*_args, **_kwargs):
        return _ScriptedSocket(messages, seen)

    real_observe = control._observe_session_current

    def observe(payload):
        real_observe(payload)
        observed.append(control.us_session())

    monkeypatch.setattr(ws_client, "connect", connect)
    monkeypatch.setattr(control, "_observe_session_current", observe)
    control.run(stop)
    assert observed[0] == (HALF_DAY_AFTER_13, None)
    assert observed[1] == (None, "A_SENT_NO_US_SESSION")
    assert control.us_session() == (None, "A_NOT_CONNECTED"), "a lost connection forgets A's session"
