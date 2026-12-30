"""The futures contract table is written for the futures trading date being traded or next to open.

11-18 (the November months' last trading day): the table was written per calendar day and kept TXFK6 and every expired
stock-future month after 15:00, so the night of trading date 11-19 still showed them as the near month (the 期貨
picker, the background list's near month) until the next morning's refresh. The refresh now runs when the futures
trading date moves on at 15:00 and drops a month whose last trading day is before it.
"""
from __future__ import annotations

from datetime import date, datetime
from types import SimpleNamespace

from service.market.lifecycle.calendar import MarketSessionCalendar
from service.market.reference import futures_contracts
from service.market.reference.futures_contracts import FuturesTable, contract_day, rows_from_contracts
from service.market.shioaji import maintenance
from service.market.shioaji.maintenance import MarketMaintenanceCoordinator


def test_the_upcoming_trading_date_moves_on_at_15_00_and_never_goes_back() -> None:
    calendar = MarketSessionCalendar()
    at = lambda *parts: calendar.upcoming_trading_date(datetime(*parts)).isoformat()
    assert at(2026, 11, 18, 14, 59) == "2026-11-18"
    assert at(2026, 11, 18, 15, 0) == "2026-11-19"
    assert at(2026, 11, 19, 3, 0) == "2026-11-19", "the night after midnight is still trading date 11-19"
    assert at(2026, 11, 20, 15, 0) == "2026-11-23", "a Friday night belongs to Monday"
    assert at(2026, 11, 21, 10, 0) == "2026-11-23", "a Saturday daytime: the next to open, not Friday again"


def _contract(code: str, ym: str, delivered: str, root: str = "TXF") -> SimpleNamespace:
    return SimpleNamespace(code=code, root=root, delivery_month=ym, delivery_date=delivered.replace("-", "/"),
                           name=root, underlying_code="", contract_size=200)


def test_the_expiry_night_table_drops_the_expired_month() -> None:
    contracts = [_contract("TXFK6", "202611", "2026-11-18"), _contract("TXFL6", "202612", "2026-12-16"),
                 _contract("CDFK6", "202611", "2026-11-18", root="CDF"), _contract("CDFL6", "202612", "2026-12-16", root="CDF")]
    day = rows_from_contracts(contracts, today=date.fromisoformat(contract_day(datetime(2026, 11, 18, 14, 0))))[0]
    night = rows_from_contracts(contracts, today=date.fromisoformat(contract_day(datetime(2026, 11, 18, 15, 0))))[0]
    assert [m.code for m in day] == ["CDFK6", "CDFL6", "TXFK6", "TXFL6"]
    assert [m.code for m in night] == ["CDFL6", "TXFL6"]


def test_the_refresh_runs_again_when_the_night_opens(monkeypatch) -> None:
    coordinator = MarketMaintenanceCoordinator()
    refreshed: list[str] = []

    def refresh(api, day: str) -> dict:
        refreshed.append(day)
        return {"ok": True, "count": 1}

    monkeypatch.setattr(coordinator, "_refresh", refresh)
    api = object()
    coordinator._current_day = "2026-11-18"   # the morning login's refresh
    assert coordinator.schedule_daily(now=datetime(2026, 11, 18, 14, 59), connected=True, api=api)["reason"] == "already_current"
    scheduled = coordinator.schedule_daily(now=datetime(2026, 11, 18, 15, 0), connected=True, api=api)
    assert scheduled == {"scheduled": True, "day": "2026-11-19"}
    coordinator._active_thread.join(5)
    assert refreshed[-1] == "2026-11-19"


def test_the_table_is_written_for_the_contract_day(monkeypatch) -> None:
    from service.market.reference import futures_contracts

    seen: dict = {}
    monkeypatch.setattr(futures_contracts, "update_from_api", lambda api, **kw: seen.update(kw) or {"ok": True})
    monkeypatch.setattr(maintenance, "SecurityMasterService",
                        lambda *a, **k: SimpleNamespace(update_master=lambda api: {"ok": True, "count": 0}))
    monkeypatch.setattr(maintenance, "process_market_layout", lambda: SimpleNamespace(shioaji_security_master="unused"))
    MarketMaintenanceCoordinator().refresh_connected(object(), day="2026-11-19")
    assert seen == {"today": date(2026, 11, 19)}


def test_the_near_month_moves_on_at_15_00_before_the_table_is_rewritten(monkeypatch) -> None:
    """The table on disk was written for 11-18 (it still holds the November months). From 15:00 every reader --
    the 期貨 picker (subscription_ops), the background list (background_demand) and TXFR1 (session._txf_month) --
    takes December as the near month, without waiting for the refresh to rewrite the table."""
    from service.market.reference import background_demand, subscription_ops

    contracts = [_contract("TXFK6", "202611", "2026-11-18"), _contract("TXFL6", "202612", "2026-12-16"),
                 _contract("CDFK6", "202611", "2026-11-18", root="CDF"), _contract("CDFL6", "202612", "2026-12-16", root="CDF")]
    written = FuturesTable(rows_from_contracts(contracts, today=date(2026, 11, 18))[0])
    monkeypatch.setattr(futures_contracts, "load_table", lambda path: written)
    monkeypatch.setattr(futures_contracts, "default_path", lambda: "unused")
    clock = {"now": datetime(2026, 11, 18, 14, 59)}

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock["now"]

    monkeypatch.setattr(futures_contracts, "datetime", Clock)
    setting = {"on": True, "trade": True, "orderbook": True, "months": []}
    assert futures_contracts.current_table().near_month("TXF").code == "TXFK6"
    clock["now"] = datetime(2026, 11, 18, 15, 0)
    table = futures_contracts.current_table()
    assert table.trading_date == "2026-11-19"
    assert table.near_month("TXF").code == "TXFL6" and table.near_month("CDF").code == "CDFL6"
    assert subscription_ops._near_month(table, "TXF") == "202612"
    assert [i["code"] for i in background_demand.futures_items(table, "CDF", setting)] == ["CDF202612"]
    assert "TXF202611" not in table.by_symbol, "the expired month is not subscribable on the night"
    # A reader holding the night's table still answers for the day session it is asked about.
    assert table.on("2026-11-18").near_month("TXF").code == "TXFK6"
    assert table.on("2026-11-19").near_month("TXF").code == "TXFL6"


def test_the_next_month_is_listed_before_the_night_it_becomes_the_near_month() -> None:
    """2027-01-20 is TXFA7's last trading day; TXFB7 is the near month from 15:00. Listed only by the refresh that
    follows 15:00 (12-16: the table was written at 15:00:02), its first 五檔 of the night were never received."""
    from service.market.reference import background_demand

    contracts = [_contract("TXFA7", "202701", "2027-01-20"), _contract("TXFB7", "202702", "2027-02-17"),
                 _contract("TXFC7", "202703", "2027-03-17")]
    table = FuturesTable(rows_from_contracts(contracts, today=date(2027, 1, 19))[0])
    product = [{"source": "shioaji", "market": "FUT", "code": "TXF", "kinds": ["trade", "orderbook"]}]
    chosen = {"instruments": [{"source": "shioaji", "market": "FUT", "code": "TXF", "trade": True, "orderbook": True,
                               "months": ["202702"]}]}

    def listed(*at: int, prefs: dict | None = None) -> list[str]:
        items = background_demand.preferred_items(product, prefs or {}, table.on(contract_day(datetime(*at))))
        assert all(item["kinds"] == ["trade", "orderbook"] for item in items)
        return [item["code"] for item in items]

    assert listed(2027, 1, 19, 14, 59) == ["TXF202701"]
    # Trading date 01-20, from its night's open to the expiring month's last session: both months.
    assert listed(2027, 1, 19, 15, 0) == listed(2027, 1, 20, 14, 59) == ["TXF202701", "TXF202702"]
    assert listed(2027, 1, 20, 9, 0, prefs=chosen) == ["TXF202701", "TXF202702"], "a chosen next month is not listed twice"
    assert listed(2027, 1, 20, 15, 0) == ["TXF202702"], "the new near month stays listed through the roll"
    # What the screens call the near month does not move before 15:00.
    assert table.on(contract_day(datetime(2027, 1, 20, 14, 59))).near_month("TXF").code == "TXFA7"
