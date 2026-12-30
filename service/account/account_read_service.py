from __future__ import annotations

import csv
import io
import json
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any, Iterable

from service.account.accounting_core import ZERO
from service.account.account_types import ledger_decimal
from service.account.trade_metrics import clock_minute, entry_band, invested_amount, return_rate
import logging
from service.platform.failure_record import record_failure


_failure_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Security:
    name: str
    market: str   # tse / otc


def stock_name(securities: dict[str, Security], market: str, code: str) -> str:
    """What a stock is called: its name in the security master ("" without one), 美股 its symbol."""
    if market == "美股":
        return code
    security = securities.get(code.upper())
    return security.name if security else ""


class AccountReadService:
    """Read-only ledger queries over the owning AccountLedgerService state.

    This mixin owns no repository, cache, lock or mutable ledger state.  The
    command service remains the single state authority and exposes these reads
    through its existing public API.
    """
    def read_securities(self) -> dict[str, Security]:
        """code -> Security of the local security master (what the provider wrote of Shioaji's contracts), the only
        source of names here; {} before the provider has written one. Its rows are read once per version of the file:
        one page asks for them several times. A master that cannot be read raises."""
        path = self.security_master_path
        if path is None:
            return {}
        from service.platform.atomic_files import read_text_shared

        try:
            info = path.stat()
            stamp = (info.st_mtime_ns, info.st_size)
            held = self._securities_read
            if held is not None and held[0] == stamp:
                return held[1]
            # Opened with delete sharing: the provider replaces the master while this reads it.
            text = read_text_shared(path, "utf-8-sig")
        except FileNotFoundError:  # not an error: no security master yet; names are blank until the provider writes it
            return {}
        securities = {code: Security(str(row.get("name") or "").strip(), str(row.get("market") or "").strip().lower())
                      for row in csv.DictReader(io.StringIO(text, newline="")) if (code := str(row.get("code") or "").strip().upper())}
        self._securities_read = (stamp, securities)
        return securities

    def _securities(self) -> dict[str, Security]:
        """read_securities for a screen: one that cannot be read is recorded, and the page shows without names."""
        try:
            return self.read_securities()
        except Exception as exc:
            record_failure(_failure_log, "reading stock names for the account view", exc)
            return {}

    def _sync_times(self) -> dict[str, Any]:
        """The last attempt and the last fully successful sync are stored separately; the screen shows the
        last success, which only a complete sync writes."""
        return {
            "last_sync_success_at": self._get_meta("last_sync_success_at"),
            "last_sync_attempt_at": self._get_meta("last_sync_attempt_at"),
            "last_sync_attempt_status": self._get_meta("last_sync_attempt_status"),
            "last_sync_attempt_error": self._get_meta("last_sync_attempt_error"),
        }

    def get_status(self) -> dict[str, Any]:
        """Return actual-account status from memory only; no SQLite or dashboard query."""
        self._count_runtime_operation("status")
        config = self._get_config_runtime_status()
        with self._lock:
            counts = dict(self._status_counts)
        return {
            "ok": True,
            "configured": bool(config.get("configured")),
            "gas_url": config.get("gas_url") or "",
            "has_token": bool(config.get("has_token")),
            "auto_sync_on_page_open": bool(config.get("auto_sync_on_page_open")),
            **self._sync_times(),
            "last_rebuild_at": self._get_meta("last_rebuild_at"),
            # The derived ledger awaits a recompute that failed after a schema change.
            "derived_state": "DEGRADED" if self._get_meta("derived_rebuild_pending") else "OK",
            "derived_error": self._get_meta("derived_rebuild_pending") or None,
            "positions_revision": int(self._get_meta("positions_revision", "0") or 0),
            "bridge": self.get_local_bridge_status(),
            "counts": counts,
        }

    def get_errors(self) -> list[dict[str, Any]]:
        """Each rebuild error with the market of the trade it names ("" when it names none or a trade that is gone),
        so a reader files it under a market without the trade list."""
        with self._connection(caller="account.read.errors") as conn:
            rows = conn.execute(
                "SELECT e.trade_id, e.message, COALESCE(t.market, '') AS market FROM rebuild_errors e "
                "LEFT JOIN raw_trades t ON t.trade_id = e.trade_id AND e.trade_id <> '' ORDER BY e.id").fetchall()
        return [dict(row) for row in rows]

    def get_raw_trades(self, limit: int | None = 300, *, trade_ids: Iterable[str] | None = None, start: str | None = None,
                       end: str | None = None, code: str | None = None, after: str | None = None,
                       market: str | None = None) -> list[dict[str, Any]]:
        """Raw transactions, newest first, with their fee / tax / 當沖 from the one versioned materialization.

        A caller that needs particular trades says which -- `trade_ids`, the dates `start`..`end` (inclusive),
        dates after `after`, a `code`, a `market` -- and gets every one of them, selected in SQL; `limit` (at most 5000; None =
        no limit, only with a filter) bounds the newest-first listing. Taking the newest N and filtering afterwards
        silently lost whatever was older.

        Fees come from order_legs, which the rebuild writes from the raw trades under DERIVED_VERSION: this
        read never re-parses, re-validates and re-splits the whole ledger on every dashboard. Only the
        rows returned are parsed, for their fills. While the materialization is not CURRENT, fee / tax are null
        (unavailable), never computed by a second path.
        """
        securities = self._securities()
        where: list[str] = []
        params: list[Any] = []
        if trade_ids is not None:
            ids = [str(trade_id) for trade_id in trade_ids]
            if not ids:
                return []
            where.append("trade_id IN (%s)" % ",".join("?" * len(ids)))
            params.extend(ids)
        for clause, value in (("trade_date >= ?", start), ("trade_date <= ?", end), ("trade_date > ?", after), ("code = ?", code),
                              ("market = ?", market)):
            if value is not None:
                where.append(clause)
                params.append(str(value))
        if limit is None and not where:
            raise ValueError("an unbounded read of the raw trades needs a filter")
        current = self.ledger_state()["state"] == "CURRENT"
        sql = "SELECT * FROM raw_trades" + (" WHERE " + " AND ".join(where) if where else "") + \
              " ORDER BY trade_date DESC,trade_time DESC,source_order DESC"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(max(1, min(int(limit), 5000)))
        with self._connection(caller="account.read.raw_trades") as conn:
            rows = conn.execute(sql, params).fetchall()
            leg_rows = []
            if current:
                # In batches: a whole market's trades are more ids than one statement may bind.
                ids = [str(row["trade_id"]) for row in rows]
                for offset in range(0, len(ids), 500):
                    batch = ids[offset:offset + 500]
                    leg_rows.extend(conn.execute(
                        "SELECT trade_id,trade_type,tax,fee FROM order_legs WHERE trade_id IN (%s)" % ",".join("?" * len(batch)),
                        batch).fetchall())
        leg_costs: dict[str, dict[str, Any]] = {}
        for leg in leg_rows:
            bucket = leg_costs.setdefault(str(leg["trade_id"]), {"fee": ZERO, "tax": ZERO, "trade_types": set()})
            bucket["fee"] += self._decimal(leg["fee"])
            bucket["tax"] += self._decimal(leg["tax"])
            bucket["trade_types"].add(str(leg["trade_type"] or ""))

        result = []
        for row in rows:
            trade_id = str(row["trade_id"])
            try:
                fills = self.parse_trade_info(row["trade_info"], str(row["market"]))
            except Exception as exc:
                record_failure(_failure_log, "parsing a trade's fills", exc)
                fills = []
            qty = sum((self._decimal(fill.qty) for fill in fills), ZERO)
            gross = sum((self._decimal(fill.amount) for fill in fills), ZERO)
            display_avg = (
                sum((self._decimal(fill.qty) * self._decimal(fill.price) for fill in fills), ZERO) / qty
                if qty else ZERO
            )
            costs = leg_costs.get(trade_id)
            result.append({
                "trade_id": trade_id,
                "date": row["trade_date"],
                "market": row["market"],
                "action": row["action"],
                "code": row["code"],
                "name": stock_name(securities, row["market"], row["code"]),
                "trade_info": row["trade_info"],
                "time": row["trade_time"],
                "qty": self._number(qty),
                "avg_price": self._number(display_avg) if qty else 0,
                "gross_amount": self._number(gross),
                "fee": self._number(costs["fee"]) if costs else (0 if current else None),
                "tax": self._number(costs["tax"]) if costs else (0 if current else None),
                # 一般 / 當沖, or both when a trade was split between them; empty while the ledger awaits its rebuild.
                "trade_types": sorted(costs["trade_types"]) if costs else [],
                # Who entered it: "paper_match" = a 模擬下單 fill (with its order), else typed in / synced.
                **self._trade_origin(row),
                "fills": [
                    {"qty": self._number(fill.qty), "price": self._number(fill.price), "amount": self._number(fill.amount)}
                    for fill in fills
                ],
            })
        return result

    @staticmethod
    def _trade_origin(row) -> dict[str, Any]:
        try:
            raw = json.loads(row["raw_json"] or "{}")
        except (TypeError, ValueError) as exc:
            record_failure(_failure_log, "reading a raw trade's raw_json", exc)
            raw = {}
        return {"source": str(raw.get("source") or ""), "order_id": str(raw.get("order_id") or ""),
                "fill_reason": str(raw.get("reason") or "")}

    def get_positions(self) -> list[dict[str, Any]]:
        securities = self._securities()
        with self._connection(caller="account.read.positions") as conn:
            rows = conn.execute("SELECT * FROM positions ORDER BY market,code").fetchall()
        return [
            {
                "market": row["market"],
                "code": row["code"],
                "name": stock_name(securities, row["market"], row["code"]),
                "qty": self._number(row["qty"]),
                "cost_amount": self._number(row["cost_amount"]),
                "avg_cost": self._number(row["avg_cost"]),
                # What closing it costs: 未實現 is net of the sell (or buy-back) fee and tax (live_position_marks.js).
                "closing_terms": self.accounting_core.closing_terms(str(row["market"]), str(row["code"])),
            }
            for row in rows
        ]

    def get_positions_revision(self) -> int:
        """Return the in-memory revision without opening SQLite."""
        return int(self._get_meta("positions_revision", "0") or 0)

    def get_realized(self, limit: int | None = 500, *, market: str | None = None, realized_date: str | None = None,
                     code: str | None = None, trade_type: str | None = None) -> list[dict[str, Any]]:
        """Realized pairs, newest first: the one read of them. `market`, `realized_date`, `code` and `trade_type` select in
        SQL, and with a filter `limit` may be None (every pair it selects). `limit` is at most 5000."""
        securities = self._securities()
        where: list[str] = []
        params: list[Any] = []
        for clause, value in (("market = ?", market), ("realized_date = ?", realized_date), ("code = ?", code), ("trade_type = ?", trade_type)):
            if value is not None:
                where.append(clause)
                params.append(str(value))
        if limit is None and not where:
            raise ValueError("an unbounded read of the realized pairs needs a filter")
        sql = ("SELECT * FROM realized_matches" + (" WHERE " + " AND ".join(where) if where else "")
               + " ORDER BY realized_date DESC, sort_order DESC, id DESC")
        if limit is not None:
            sql += " LIMIT ?"
            params.append(max(1, min(int(limit), 5000)))
        with self._connection(caller="account.read.realized") as conn:
            rows = conn.execute(sql, params).fetchall()
        return [self._pair_row(row, securities) for row in rows]

    def _pair_row(self, row: Any, securities: dict[str, Security]) -> dict[str, Any]:
        """One realized pair as every answer carries it (每日明細, 配對明細, 損益分布, 個股數據, 歷史回放's 當沖 list): the
        ledger's amounts, its 報酬率 (profit over what was put in, trade_metrics), its entry and exit -- each whether it
        was a buy, the day, the clock as it was entered (HH:MM or HH:MM:SS, "" without one) and the price; a 空 is entered by its sell --, the entry minute
        and entry-time band of a 當沖 (trade_metrics), and the closing_terms its replay prices the pair at the replay price with (core/trade_costs.js)."""
        direction = str(row["direction"] or "")
        trade_type = str(row["trade_type"] or "")
        market = str(row["market"])
        code = str(row["code"])
        buy_ref = str(row["buy_ref"] or "")
        sell_ref = str(row["sell_ref"] or "")
        profit = ledger_decimal(row["profit"])
        invested = invested_amount(direction, ledger_decimal(row["buy_amount"]), ledger_decimal(row["sell_amount"]))
        roi = return_rate([(profit, invested)])
        realized_date = str(row["realized_date"])
        # A 當沖's refs are its times, a 一般 pair's its days.
        buy, sell = ({"buy": side == "buy", "day": realized_date if trade_type == "當沖" else ref, "time": str(row[f"{side}_time"]),
                      "price": self._number(row[f"{side}_price"])} for side, ref in (("buy", buy_ref), ("sell", sell_ref)))
        entered, left = (sell, buy) if direction == "空" else (buy, sell)
        minute = clock_minute(entered["time"]) if trade_type == "當沖" else None
        try:
            hold_period: int | float | None = self._number(Decimal(str(row["hold_period"] or "0")))
        except InvalidOperation:  # not an error: a hold period that is not a number is shown as unknown
            hold_period = None
        return {
            "id": int(row["id"]),
            "realized_date": realized_date,
            "market": market,
            "code": code,
            "name": stock_name(securities, market, code),
            "trade_type": trade_type,
            "direction": direction,
            **{key: self._number(row[key]) for key in ("qty", "buy_price", "sell_price", "buy_amount", "sell_amount", "tax", "fee",
                                                        "buy_fee", "sell_fee")},
            "profit": self._number(profit),
            "roi": None if roi is None else float(roi),
            "invested_amount": self._number(invested),
            "buy_ref": buy_ref,
            "sell_ref": sell_ref,
            **{key: str(row[key]) for key in ("buy_time", "sell_time", "buy_trade_id", "sell_trade_id")},
            "entry": entered,
            "exit": left,
            "entry_minute": minute,
            "entry_band": entry_band(minute),
            "hold_period": hold_period,
            "sort_order": int(row["sort_order"] or 0),
            "closing_terms": self.accounting_core.closing_terms(market, code, trade_type),
        }
