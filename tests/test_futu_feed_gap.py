"""The time OpenD delivered nothing is a gap Market Runtime is told of (a provider restart, an OpenD down or not up yet).

US 11-25, 12-11 and 12-23: a restart or an OpenD that came up late lost minutes to hours of prints while every
`source_gaps` stayed 0 and the day read COMPLETE.
"""
from __future__ import annotations

from unittest.mock import MagicMock

from service.market.futu import opend_lifecycle as futu
from tests.support.futu_service import context_holder, futu_service


class Evidence:
    def __init__(self, rows):
        self.rows = rows

    def sessions(self, source):
        return sorted(self.rows)

    def summary(self, *window):
        return self.rows[window]


def service(tmp_path, monkeypatch, *, rows, subscribed):
    svc = futu_service(tmp_path, monkeypatch)
    svc.event_sink.evidence = Evidence(rows)
    monkeypatch.setattr(svc.subscription_manager, "confirmed_snapshot", lambda: set(subscribed))
    return svc


def test_a_new_process_reports_the_gap_from_the_newest_stored_event(tmp_path, monkeypatch):
    rows = {("futu", "US", "2026-12-22", "FULL"): {"last_ts_ns": 500}, ("futu", "US", "2026-12-23", "FULL"): {"last_ts_ns": 900}}
    subscribed: list = []
    svc = service(tmp_path, monkeypatch, rows=rows, subscribed=subscribed)
    monkeypatch.setattr(svc.subscription_manager, "confirmed_snapshot", lambda: set(subscribed))
    context = MagicMock()
    context.status = "READY"
    context_holder["context"] = context
    monkeypatch.setattr(futu, "_opend_port_reachable", lambda *args, **kwargs: True)
    monkeypatch.setattr(svc.opend_lifecycle, "run_operation", lambda name, step: step()["ok"] if name == "feed_gap" else True)
    cycles = []

    def wait(timeout=None):
        cycles.append(1)
        if len(cycles) == 2:   # Market Runtime's plan comes after the first cycle
            subscribed.extend([("US.NVDA", "TICKER"), ("US.NVDA", "QUOTE"), ("US.AAPL", "TICKER")])
        if len(cycles) >= 5:
            svc._stop.set()

    monkeypatch.setattr(svc._wake, "wait", wait)
    svc.opend_lifecycle.run()
    [call] = svc.event_sink.report_outage.call_args_list
    assert call.args[0] == [("US", "US.AAPL"), ("US", "US.NVDA")]
    assert call.args[1] == 900 and call.args[2] > 900 and call.kwargs == {"connection": "opend"}


def test_within_a_process_the_gap_starts_at_its_last_callback(tmp_path, monkeypatch):
    svc = service(tmp_path, monkeypatch, rows={("futu", "US", "2026-12-23", "FULL"): {"last_ts_ns": 900}}, subscribed=[("US.NVDA", "QUOTE")])
    assert svc.feed_stopped_ns() == 900
    svc._observe_callback("US.NVDA", "quote")
    assert svc.feed_stopped_ns() > 1_700_000_000 * 10**9, "this process's own callback, not the stored event"
    assert svc.report_feed_gap(0, 10) is True and not svc.event_sink.report_outage.called, "nothing ever came: no start to name"
