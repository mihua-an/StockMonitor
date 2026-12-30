"""While a quote context is open, OpenD liveness comes from the context's own state, never from a TCP probe.

2026-10-15: a connect/close probe on every 0.2 s cycle (~17k per hour) made OpenD's API listener stop accepting
after ~44k of them; KeepAlive then failed, the context was lost and no reconnect could ever succeed.
"""
from __future__ import annotations

from unittest.mock import MagicMock

from service.market.futu import opend_lifecycle as futu
from tests.support.futu_service import context_holder, futu_service


def test_connected_cycles_open_no_probe_connections(tmp_path, monkeypatch):
    svc = futu_service(tmp_path, monkeypatch)
    context = MagicMock()
    context.status = "READY"
    context_holder["context"] = context
    probes = []
    monkeypatch.setattr(futu, "_opend_port_reachable", lambda *args, **kwargs: probes.append(1) or True)
    cycles = []
    real_wait = svc._wake.wait

    def wait(timeout=None):
        cycles.append(1)
        if len(cycles) >= 50:
            svc._stop.set()
        return real_wait(0)
    monkeypatch.setattr(svc._wake, "wait", wait)
    svc.opend_lifecycle.run()
    assert len(cycles) >= 50
    assert len(probes) == 1   # the one check before opening the context, none per cycle


def test_an_opend_not_up_at_the_start_is_recorded_once_and_ends_when_it_answers(tmp_path, monkeypatch, caplog):
    # 11-17 to 11-20 the provider ran 2.3 days without OpenD and wrote no line anywhere.
    svc = futu_service(tmp_path, monkeypatch)
    context = MagicMock()
    context.status = "READY"
    context_holder["context"] = context
    recovery = MagicMock()
    recovery.open = False
    recovery.failed.side_effect = lambda *args, **kwargs: setattr(recovery, "open", True)
    recovery.finish.side_effect = lambda *args, **kwargs: recovery.open and not setattr(recovery, "open", False)
    monkeypatch.setattr(futu, "Recovery", lambda **kwargs: recovery)
    answers = iter([False, False, True])
    monkeypatch.setattr(futu, "_opend_port_reachable", lambda *args, **kwargs: next(answers))
    monkeypatch.setattr(svc._stop, "wait", lambda timeout=None: False)
    monkeypatch.setattr(svc._wake, "wait", lambda timeout=None: svc._stop.set())
    with caplog.at_level("WARNING"):
        svc.opend_lifecycle.run()
    assert [call.args[0] for call in recovery.failed.call_args_list] == ["opend_not_up_at_start"] * 2
    assert recovery.finish.call_args_list[0].args == ("succeeded",)
    lines = [r.getMessage() for r in caplog.records if "OpenD" in r.getMessage()]
    assert len(lines) == 2 and "not connected since this provider started" in lines[0] and "answers again" in lines[1], lines


def test_context_that_left_ready_is_treated_as_lost(tmp_path, monkeypatch):
    svc = futu_service(tmp_path, monkeypatch)
    context = MagicMock()
    context.status = "WAIT_RECONNECT"
    context_holder["context"] = context
    monkeypatch.setattr(futu, "_opend_port_reachable", lambda *args, **kwargs: True)
    monkeypatch.setattr(svc._stop, "wait", lambda timeout=None: svc._stop.set())
    svc.opend_lifecycle.run()
    assert "stopped answering (quote context WAIT_RECONNECT)" in svc._opend.last_error
    context.close.assert_called()
