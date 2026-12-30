"""A FutuMarketService whose OpenD is a stand-in: no SDK, no network."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

from service.market.futu.service import FutuMarketService


def futu_service(tmp_path, monkeypatch):
    monkeypatch.setenv("FUTU_SECURITY_MASTER_FILE", str(tmp_path / "security.csv"))
    svc = FutuMarketService(tmp_path / "futu.db", event_sink=MagicMock())
    svc._opend.context_generation = 42
    svc.advance_context_generation = lambda value: value
    svc._opend.sdk = SimpleNamespace(RET_OK=0, SubType=SimpleNamespace(
        QUOTE="QUOTE", RT_DATA="RT_DATA", TICKER="TICKER", ORDER_BOOK="ORDER_BOOK"))
    svc._opend.sdk.OpenQuoteContext = lambda **kwargs: context_holder["context"]
    monkeypatch.setattr(svc.opend_lifecycle, "load_sdk", lambda: svc._opend.sdk)
    monkeypatch.setattr(svc.opend_lifecycle, "install_push_handlers", lambda context: None)
    monkeypatch.setattr(svc.opend_lifecycle, "run_operation", lambda name, step: True)
    svc.poll_seconds = 0.0
    return svc


context_holder: dict = {}
