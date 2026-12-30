"""What the 交易模擬 page reads: the days it can draw, a day's files, and what the App knows outside them -- names, the
paper ledger's money and trade terms, the large-order rule in use, and what the user really made that day."""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Any, Callable

from service.account.paper_orders import WHOLE_WINDOW
from service.market.reference import sector_indexes
from service.market.semantics.twse_price_policy import PRICE_POLICY, price_policy_projection
from service.market.shared.session_identity_contract import market_sessions, session_hours
from service.platform.failure_record import record_failure
from service.trade_simulator.days import LedgerDamaged, day_file, read_ledger, ready_days

_failure_log = logging.getLogger(__name__)
LARGE_ORDER_SCOPE = {"source": "shioaji", "market": "STK"}


def active_large_order_rule() -> dict[str, Any] | None:
    """設定 → 大單's rule for Taiwan stocks, as Rust B reads it; None when no revision is active."""
    from config.config_revisions import ConfigRevisionStore, config_root

    values = (ConfigRevisionStore(config_root(), "flow_rules").active() or {}).get("values") or {}
    return next((rule for rule in values.get("rules") or [] if rule.get("match") == LARGE_ORDER_SCOPE), None)


class SimulatorReads:
    def __init__(self, root: Callable[[], Path], *, catalog: Any, industry_index: Callable[[str], dict[str, Any] | None], actual: Any, paper: Any, large_order_rule: Callable[[], dict[str, Any] | None] = active_large_order_rule) -> None:
        self.root, self.catalog, self.industry_index, self.actual, self.paper, self.large_order_rule = root, catalog, industry_index, actual, paper, large_order_rule

    def days(self) -> dict[str, Any]:
        """The days that can be drawn, newest first, and when the last check for new ones ended."""
        try:
            ledger = read_ledger(self.root())
        except LedgerDamaged as exc:
            record_failure(_failure_log, "reading the trade simulator's days", exc)
            return {"ok": False, "error": "回放的日子清單讀不出來"}
        return {"ok": True, "days": list(ready_days(self.root())), "checked_at": ledger.get("checked_at")}

    def file(self, day: str, name: str) -> Path | None:
        return day_file(self.root(), day, name)

    def session(self, day: str) -> dict[str, Any] | None:
        """What a round on `day` needs beside the day's files; None for a day that cannot be drawn."""
        held = ready_days(self.root()).get(day)
        if held is None:
            return None
        settings = self.paper.get_capital_settings()["markets"]["台股"]
        core = self.paper.accounting_core
        return {
            "ok": True, "day": day, "names": {code: self._product("shioaji", code) for code in held["codes"]} | {code: self._product("futu", code) for code in held["us"]},
            "indexes": sector_indexes.industry_indexes(), "large_order": self.large_order_rule(), "price_policy": price_policy_projection(),
            "hours": {name: session_hours("shioaji", market, session) for name, market, session in (("stock", "STK", "DAY"), ("index", "IDX", "DAY"), ("futures", "FUT", "DAY"), ("night", "FUT", "NIGHT"))}
                     | {"us": market_sessions("futu", "US"), "orders_from": WHOLE_WINDOW[0]},
            "capital": {"principal": float(settings.get("initial_principal") or 0), "limit": float(settings.get("daily_limit") or 0)},
            "terms": {kind: {"ordinary": core.tw_closing_terms_of_kind(kind), "day_trade": core.tw_closing_terms_of_kind(kind, "當沖")} for kind in PRICE_POLICY["tick_table_of_kind"]},
            "actual": self._actual(day),
        }

    def _product(self, source: str, code: str) -> dict[str, Any]:
        row = self.catalog.metadata(source, code)
        index = self.industry_index(code) if source == "shioaji" else None
        return {"name": row.get("name") or code, "type": row.get("type") or "", "market": row.get("market") or "", "industry_name": row.get("industry_name") or "",
                "index": index["code"] if index else None}

    def _actual(self, day: str) -> dict[str, list[dict[str, Any]]]:
        """The user's own day trades of 台股 that day, by stock: side, shares, prices, minutes and profit."""
        out: dict[str, list[dict[str, Any]]] = {}
        for pair in reversed(self.actual.get_realized(None, market="台股", realized_date=day, trade_type="當沖")):
            entry, left = pair["entry"], pair["exit"]
            out.setdefault(pair["code"], []).append({"side": 1 if entry["buy"] else -1, "qty": int(pair["qty"]), "in": entry["price"], "out": left["price"],
                                                     "in_time": entry["time"], "out_time": left["time"], "profit": round(pair["profit"])})
        return out
