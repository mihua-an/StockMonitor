"""The derived ledger tables carry their version; a ledger of another version is rebuilt once at start,
and the pages read only a current materialization -- a stale one is reported unavailable, never read from old tables."""
from __future__ import annotations

import json
from pathlib import Path


def _ledger(tmp_path):
    from service.account.actual_account_service import ActualAccountService

    return ActualAccountService(db_path=tmp_path / "actual.db", config_path=tmp_path / "config.json",
                                security_master_path=tmp_path / "master.csv")


def test_an_older_derived_version_is_rebuilt_once_and_stale_analytics_are_unavailable(tmp_path, monkeypatch):
    from service.account import account_ledger_service as als

    monkeypatch.setenv("STOCK_MONITOR_SQLITE_DIAGNOSTICS", "0")
    golden = json.loads((Path(__file__).parent / "fixtures/accounting_golden.json").read_text(encoding="utf-8"))
    ledger = _ledger(tmp_path)
    try:
        ledger.replace_raw_trades(golden["trades"])
        assert ledger.ledger_state()["state"] == "CURRENT"
        assert ledger.get_stocks("台股")["items"], "a current ledger has per-stock figures"
        # An older build: another version and a pair table without the columns this one reads.
        ledger._set_meta(als.DERIVED_VERSION_KEY, "1")
        with ledger._connection(caller="test.old_shape") as conn:
            for column in ("buy_trade_id", "sell_trade_id", "buy_time", "sell_time"):
                conn.execute(f"ALTER TABLE realized_matches DROP COLUMN {column}")
        assert ledger.ledger_state()["state"] == "REBUILD_PENDING"
        # Nothing at all is computed from it: every page says why instead.
        for page in (ledger.get_overview("台股"), ledger.get_days("台股"), ledger.get_trades("台股"), ledger.get_pairs("台股"),
                     ledger.get_stocks("台股"), ledger.get_stock("台股", "2330"), ledger.get_checks("台股"),
                     ledger.get_reconciliation("台股", "2330", "0")):
            assert page["ok"] and page["available"] is False and not {"items", "days", "figures", "columns", "checks"} & set(page)
            assert page["ledger_state"]["state"] == "REBUILD_PENDING" and page["ledger_state"]["reason"]
        daytrade = ledger.get_daytrade_analysis("台股")
        assert daytrade["available"] is False and "pairs" not in daytrade and daytrade["ledger_state"]["state"] == "REBUILD_PENDING"
    finally:
        assert ledger.shutdown()["ok"]
    # The next start rebuilds it once, and it is current again.
    reopened = _ledger(tmp_path)
    try:
        assert reopened.ledger_state()["state"] == "CURRENT"
        assert reopened.get_pairs("台股")["items"][0]["buy_trade_id"]
    finally:
        assert reopened.shutdown()["ok"]
