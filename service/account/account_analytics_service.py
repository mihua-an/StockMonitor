from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any, Mapping

from service.account import capital
from service.account.accounting_core import ZERO
from service.account.daytrade_scope import Scope
from service.account.ledger_days import period_start
from service.account.trade_metrics import (ENTRY_PRICE_BANDS, ENTRY_TIME_BANDS, HOLD_TIME_BANDS, band_descriptions, breakeven_rate,
                                           entry_band_index, entry_price, entry_price_band_index, hold_band_index, metric_summary,
                                           profit_total, required_payoff, trade_weekday)
import logging
from service.platform.failure_record import record_failure


ACCOUNT_MARKETS = ("台股", "美股")


def checked_market(market: Any) -> str:
    value = str(market or "")
    if value not in ACCOUNT_MARKETS:
        raise ValueError(f"market must be one of {', '.join(ACCOUNT_MARKETS)}, not {value!r}")
    return value


_failure_log = logging.getLogger(__name__)


class AccountAnalyticsService:
    """Ledger analytics and dashboard projection over the single ledger state.

    No trades, positions or realized matches are duplicated here; analytics
    reads the command-owned repository and uses the command-owned dashboard
    cache.
    """
    def _profit_total(self, rows: list[dict[str, Any]]) -> Decimal:
        return profit_total(self._decimal(row.get("profit")) for row in rows)

    _RATE_FIELDS = ("win_rate", "profit_loss_ratio", "long_win_rate", "short_win_rate", "return_rate", "long_return_rate",
                    "short_return_rate")

    def _metric_summary(self, rows: list[dict[str, Any]], label: str = "") -> dict[str, Any]:
        """trade_metrics.metric_summary of pair rows, as the numbers the desktop answers carry (money exact, rates as
        floats, None kept)."""
        stats = metric_summary((self._decimal(row.get("profit")), str(row.get("direction") or ""),
                                self._decimal(row.get("invested_amount"))) for row in rows)
        output: dict[str, Any] = {"label": label}
        for key, value in stats.items():
            if value is None or isinstance(value, int):
                output[key] = value
            elif key in self._RATE_FIELDS:
                output[key] = float(value)
            else:
                output[key] = self._number(value)
        return output

    def get_daytrade_analysis(self, market: str, asked: Mapping[str, str] | None = None) -> dict[str, Any]:
        """損益分布 of the 當沖 of one market over a daytrade_scope.Scope, computed here and only here: the summary, the
        mini report, the week / month / weekday tables, the hold-time, entry-time (with their descriptions) and entry-price bands,
        the entry x hold matrix, and the pairs themselves (newest first). Every group
        names its pairs by id (`pair_ids`) so the page opens a group's trades without regrouping them."""
        market = checked_market(market)
        scope, rest = Scope.read(asked or {})
        if rest:
            raise ValueError(f"no such choice: {sorted(rest)}")
        ledger_state = self.ledger_state()
        if ledger_state["state"] != "CURRENT":
            return {"ok": True, "market": market, "available": False, "ledger_state": ledger_state}
        pairs = [row for row in self.get_realized(None, market=market, trade_type="當沖") if scope.counts(row)]

        def group(rows: list[dict[str, Any]], label: str, **extra: Any) -> dict[str, Any]:
            return {**self._metric_summary(rows, label), **extra, "pair_ids": [row["id"] for row in rows]}

        def bands(index_of, table) -> list[dict[str, Any]]:
            buckets: list[list[dict[str, Any]]] = [[] for _ in table]
            for row in pairs:
                index = index_of(row)
                if index is not None:
                    buckets[index].append(row)
            return [group(rows, table[index][0], bucket_index=index) for index, rows in enumerate(buckets)]

        hold_index = lambda row: hold_band_index(row["hold_period"])
        entry_index = lambda row: entry_band_index(row["entry_minute"])
        price_index = lambda row: entry_price_band_index(entry_price(
            row["direction"], self._decimal(row["buy_price"]), self._decimal(row["sell_price"])))
        matrix_rows = []
        for entry_position, (label, _lower, _upper) in enumerate(ENTRY_TIME_BANDS):
            cells: list[list[dict[str, Any]]] = [[] for _ in HOLD_TIME_BANDS]
            for row in pairs:
                if entry_index(row) == entry_position and hold_index(row) is not None:
                    cells[hold_index(row)].append(row)
            matrix_rows.append({"label": label, "counts": [len(cell) for cell in cells],
                                "pair_ids": [[row["id"] for row in cell] for cell in cells],
                                "values": [self._number(self._profit_total(cell)) if cell else None for cell in cells]})

        return {
            "ok": True, "market": market, "available": True, "ledger_state": ledger_state,
            "summary": self._metric_summary(pairs, "當沖"),
            "mini_report": self._daytrade_mini_report(pairs),
            "periods": {"week": self._daytrade_periods(pairs, "week"), "month": self._daytrade_periods(pairs, "month")},
            "weekdays": [group([row for row in pairs if self._weekday(row) == weekday], label, weekday=weekday)
                         for weekday, label in enumerate(("週一", "週二", "週三", "週四", "週五"), start=1)],
            "bands": band_descriptions(),
            "hold_time": bands(hold_index, HOLD_TIME_BANDS),
            "entry_time": bands(entry_index, ENTRY_TIME_BANDS),
            "entry_price": bands(price_index, [(f"{lower} 以上" if upper is None else f"{lower}~{upper}",) for lower, upper in ENTRY_PRICE_BANDS]),
            "matrix": {"columns": [label for label, _lower, _upper in HOLD_TIME_BANDS], "rows": matrix_rows},
            "pairs": pairs,
        }

    @staticmethod
    def _weekday(row: dict[str, Any]) -> int | None:
        """trade_metrics.trade_weekday of a pair's realized date; None for a date that is not one."""
        try:
            day = date.fromisoformat(str(row["realized_date"]))
        except ValueError:  # not an error: a date that is not ISO belongs to no weekday by contract
            return None
        return trade_weekday(day)

    def _daytrade_periods(self, pairs: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
        """The weeks (from Monday; labelled YYYY/MM/Wn) or months (YYYY/MM) with 當沖 pairs, newest first."""
        groups: dict[str, tuple[str, list[dict[str, Any]]]] = {}
        for row in pairs:
            try:
                day = date.fromisoformat(str(row["realized_date"]))
            except ValueError:  # not an error: a date that is not ISO belongs to no period by contract
                continue
            if kind == "month":
                key, label = f"{day:%Y-%m}", f"{day:%Y/%m}"
            else:
                monday = day - timedelta(days=day.weekday())
                key, label = monday.isoformat(), f"{monday:%Y/%m}/W{(monday.day - 1) // 7 + 1}"
            groups.setdefault(key, (label, []))[1].append(row)
        return [{**self._metric_summary(rows, label), "pair_ids": [row["id"] for row in rows]}
                for _key, (label, rows) in sorted(groups.items(), reverse=True)]

    def _daytrade_mini_report(self, pairs: list[dict[str, Any]]) -> dict[str, Any]:
        """數據小報表: the summary's figures with the average cost and hold times, the biggest win and loss, and how
        far the win rate and 盈虧比 are from breaking even. None where there is nothing to measure."""
        summary = metric_summary((self._decimal(row["profit"]), row["direction"], self._decimal(row["invested_amount"])) for row in pairs)
        wins = [row for row in pairs if self._decimal(row["profit"]) > 0]
        losses = [row for row in pairs if self._decimal(row["profit"]) < 0]
        mean = lambda values: sum(values, ZERO) / len(values) if values else None
        holds = lambda rows: [self._decimal(row["hold_period"]) for row in rows if row["hold_period"] is not None]
        biggest_win = max(wins, key=lambda row: self._decimal(row["profit"]), default=None)
        biggest_loss = min(losses, key=lambda row: self._decimal(row["profit"]), default=None)
        rate, payoff = summary["win_rate"], summary["profit_loss_ratio"]
        required, breakeven = required_payoff(rate), breakeven_rate(payoff)
        money = lambda value: None if value is None else self._number(value)
        ratio = lambda value: None if value is None else float(value)
        return {
            "total_count": summary["total_count"], "win_count": summary["win_count"], "loss_count": summary["loss_count"],
            "win_rate": ratio(rate),
            "avg_cost": money(mean([self._decimal(row["tax"]) + self._decimal(row["fee"]) for row in pairs])),
            "avg_hold": ratio(mean(holds(pairs))), "avg_win_hold": ratio(mean(holds(wins))), "avg_loss_hold": ratio(mean(holds(losses))),
            "biggest_win_hold": biggest_win["hold_period"] if biggest_win else None,
            "biggest_loss_hold": biggest_loss["hold_period"] if biggest_loss else None,
            "avg_win": money(summary["avg_win"]), "biggest_win_amount": biggest_win["profit"] if biggest_win else None,
            "avg_loss": money(summary["avg_loss"]), "biggest_loss_amount": biggest_loss["profit"] if biggest_loss else None,
            "payoff_ratio": ratio(payoff), "required_payoff_ratio": ratio(required),
            "payoff_gap": ratio(payoff - required) if payoff is not None and required is not None else None,
            "breakeven_rate": ratio(breakeven),
            "win_rate_gap": ratio(rate - breakeven) if rate is not None and breakeven is not None else None,
            "expectancy": money(summary["expectancy"]),
        }

    def ledger_state(self) -> dict[str, Any]:
        """Whether the derived tables are the current version's: CURRENT, or REBUILD_PENDING with why. Analytics
        read only a CURRENT materialization; anything else is reported unavailable, never patched from other tables."""
        from service.account.account_ledger_service import DERIVED_REBUILD_PENDING, DERIVED_VERSION, DERIVED_VERSION_KEY

        pending = self._get_meta(DERIVED_REBUILD_PENDING)
        version = self._get_meta(DERIVED_VERSION_KEY)
        if pending or version != DERIVED_VERSION:
            return {"state": "REBUILD_PENDING", "derived_version": version or None, "expected_version": DERIVED_VERSION,
                    "reason": pending or "the ledger was built by another version; it is rebuilt at the next start or by 重新計算"}
        return {"state": "CURRENT", "derived_version": version}

    def _stock_ledger_stats(self, market: str) -> dict[str, dict[str, Any]]:
        """每檔股票的現股 / 當沖成交金額、費稅與目前庫存 -- read from the one versioned materialization (order_legs,
        positions) the rebuild writes from the raw trades."""
        with self._connection(caller="account.analytics.stock_ledger") as conn:
            stored_legs = conn.execute(
                """
                SELECT code,trade_type,action,qty,gross_amount,tax,fee
                FROM order_legs
                WHERE market=?
                ORDER BY code,trade_type,id
                """,
                (market,),
            ).fetchall()
            stored_positions = conn.execute(
                "SELECT code,qty,cost_amount,avg_cost FROM positions WHERE market=?",
                (market,),
            ).fetchall()

        def blank_bucket() -> dict[str, Any]:
            return {
                "buy_qty": ZERO, "sell_qty": ZERO,
                "buy_amount": ZERO, "sell_amount": ZERO,
                "tax": ZERO, "fee": ZERO,
                "leg_count": 0,
            }

        result: dict[str, dict[str, Any]] = {}

        for row in stored_legs:
            code = str(row["code"])
            item = result.setdefault(code, {"normal": blank_bucket(), "daytrade": blank_bucket()})
            key = "daytrade" if str(row["trade_type"]) == "當沖" else "normal"
            bucket = item[key]
            bucket["leg_count"] += 1
            qty = self._decimal(row["qty"])
            amount = self._decimal(row["gross_amount"])
            if str(row["action"]) == "買進":
                bucket["buy_qty"] += qty
                bucket["buy_amount"] += amount
            else:
                bucket["sell_qty"] += qty
                bucket["sell_amount"] += amount
            bucket["tax"] += self._decimal(row["tax"])
            bucket["fee"] += self._decimal(row["fee"])

        for row in stored_positions:
            code = str(row["code"])
            item = result.setdefault(code, {"normal": blank_bucket(), "daytrade": blank_bucket()})
            item["position"] = {
                "qty": self._decimal(row["qty"]),
                "cost_amount": self._decimal(row["cost_amount"]),
                "avg_cost": self._decimal(row["avg_cost"]),
            }

        for item in result.values():
            item.setdefault("position", {"qty": ZERO, "cost_amount": ZERO, "avg_cost": ZERO})
        return result

    def _daily_settlement_map(self, market: str) -> dict[str, Decimal]:
        """依交易日計算實際現金交割淨額（每個 leg 的 AccountingCore.trade_cash）。

        order_legs 已包含同一委託拆分後的費稅，因此直接逐 leg 加總可保持
        與帳務核心相同的取整 / 美分精度規則。
        """
        with self._connection(caller="account.analytics.daily_settlement") as conn:
            rows = conn.execute(
                """
                SELECT trade_date,action,gross_amount,fee,tax
                FROM order_legs
                WHERE market=?
                ORDER BY trade_date,source_order,id
                """,
                (market,),
            ).fetchall()

        result: dict[str, Decimal] = {}
        for row in rows:
            trade_date = str(row["trade_date"] or "")
            cash = self.accounting_core.trade_cash(str(row["action"]), *(self._decimal(row[key]) for key in ("gross_amount", "fee", "tax")))
            result[trade_date] = result.get(trade_date, ZERO) + cash
        return result

    def _daily_normal_trade_map(self, market: str) -> dict[str, Decimal]:
        """每天現股(一般)的純買賣差：賣出價金 - 買進價金，不含費稅。"""
        with self._connection(caller="account.analytics.daily_normal") as conn:
            db_rows = conn.execute(
                """
                SELECT trade_date,action,gross_amount
                FROM order_legs
                WHERE market=? AND trade_type='一般'
                ORDER BY trade_date,source_order,id
                """,
                (market,),
            ).fetchall()
        result: dict[str, Decimal] = {}
        for row in db_rows:
            trade_date = str(row["trade_date"] or "")
            gross = self._decimal(row["gross_amount"])
            value = gross if str(row["action"] or "") == "賣出" else -gross
            result[trade_date] = result.get(trade_date, ZERO) + value
        return result

    def market_performance(self, conn) -> dict[str, dict[str, Decimal]]:
        """The one per-market performance of a ledger: realized today / this week / this month, all of it as its 當沖
        and 一般 parts, and the holding cost (every open position's cost_amount, a short's proceeds included). Summed
        by SQLite over `conn` (the caller's read, so a dashboard or a phone snapshot stays one ledger version), exactly
        and strictly as ledger Decimals (ledger_sum): a stored amount that is not a number raises LedgerDataError,
        never counts as zero. Each market's days are counted from its own today. 首頁 (get_overview) and the
        phone's summary select from it."""
        errors: list[Exception] = []
        to_decimal = self._decimal

        class LedgerSum:
            def __init__(self) -> None:
                self.total = ZERO

            def step(self, value: Any) -> None:
                try:
                    self.total += to_decimal(value)
                except Exception as exc:  # carried out of SQLite (which would replace it with its own error) and raised
                    errors.append(exc)

            def finalize(self) -> str:
                return str(self.total)

        iso = "realized_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"
        conn.create_aggregate("ledger_sum", 1, LedgerSum)
        realized = []
        for market in ACCOUNT_MARKETS:
            today = capital.market_today(market)
            realized += conn.execute(
                f"""SELECT market,
                       ledger_sum(CASE WHEN {iso} AND realized_date = ? THEN profit END) AS today,
                       ledger_sum(CASE WHEN {iso} AND realized_date BETWEEN ? AND ? THEN profit END) AS week,
                       ledger_sum(CASE WHEN {iso} AND realized_date BETWEEN ? AND ? THEN profit END) AS month,
                       ledger_sum(CASE WHEN trade_type = '當沖' THEN profit END) AS daytrade_profit,
                       ledger_sum(CASE WHEN trade_type <> '當沖' THEN profit END) AS normal_profit
                FROM realized_matches WHERE market = ? GROUP BY market""",
                (today, period_start("week", today), today, period_start("month", today), today, market)).fetchall()
        holding = conn.execute("SELECT market, ledger_sum(cost_amount) AS cost FROM positions GROUP BY market").fetchall()
        if errors:
            raise errors[0]
        fields = ("today", "week", "month", "daytrade_profit", "normal_profit")
        output = {market: {**{field: ZERO for field in fields}, "holding_cost": ZERO} for market in ACCOUNT_MARKETS}
        for row in realized:
            output[str(row["market"])].update({field: Decimal(row[field]) for field in fields})
        for row in holding:
            if str(row["market"]) in output:
                output[str(row["market"])]["holding_cost"] = Decimal(row["cost"])
        return output

    def _dashboard_signature(self) -> tuple[Any, ...]:
        """What the dashboard is a function of: the ledger's logical revision (every write, trades and meta such as
        每日額度 alike, advances it -- account_repository.LEDGER_REVISION), the security master's names, and the
        date of each market."""
        def stat_signature(path: Path | None) -> tuple[int, int] | None:
            if path is None:
                return None
            try:
                stat = path.stat()
                return int(stat.st_size), int(stat.st_mtime_ns)
            except FileNotFoundError:  # not an error: no security master: names are blank
                return None
        # What a dashboard says of today depends on the market's date, so a new day of either market is a new
        # dashboard even when no file changed (yesterday's 額度 must not show after that market's midnight).
        return (
            self.ledger_revision(),
            stat_signature(self.security_master_path),
            *(capital.market_today(market) for market in ACCOUNT_MARKETS),
        )

    def get_dashboard(self) -> dict[str, Any]:
        self._count_runtime_operation("dashboard")
        # The parts below are separate reads. A write landing between them would mix two ledger versions in ONE
        # response (0 positions next to the new buy), so a read that saw a write is thrown away and read
        # again. After two lost races the last attempt holds the ledger lock, which rebuild() also takes, so the
        # response is always one version and the retry is bounded.
        for attempt in range(3):
            signature = self._dashboard_signature()
            with self._lock:
                if (
                    self._dashboard_cache_value is not None
                    and self._dashboard_cache_signature == signature
                ):
                    return self._dashboard_cache_value
                generation = getattr(self, "_dashboard_generation", 0)
            if attempt < 2:
                value = self._read_dashboard()
            else:
                with self._lock:
                    value = self._read_dashboard()
            with self._lock:
                # The signature is the one taken BEFORE the reads, so a change during them can never be hidden;
                # a mixed result is neither returned nor cached.
                if getattr(self, "_dashboard_generation", 0) == generation and self._dashboard_signature() == signature:
                    self._dashboard_cache_signature = signature
                    self._dashboard_cache_value = value
                    return value
                after = (getattr(self, "_dashboard_generation", 0), self._dashboard_signature())
                if attempt == 2:
                    # Read under the lock, so no rebuild ran in between; only the file stat moved (a non-rebuild
                    # write such as meta). Consistent, just not cacheable under the old signature.
                    self._record_dashboard_reread(attempt + 1, (generation, signature), after)
                    return value
            # A write landed during the reads; the mixed result is thrown away and read again -- recorded.
            self._record_dashboard_reread(attempt + 1, (generation, signature), after)
        raise AssertionError("unreachable")

    def _record_dashboard_reread(self, attempt: int, before: tuple[Any, Any], after: tuple[Any, Any]) -> None:
        """Which ledger, and what moved under the read: its write generation and file signature before and
        after, so the event tells them apart."""
        try:
            from service.platform.remediation import emitter

            emitter().emit(component="account_dashboard", mechanism_id="account.dashboard_reread",
                           trigger_reason="ledger_changed_during_read", outcome="succeeded", attempt=attempt,
                           detail={"ledger": Path(str(self.db_path)).name if getattr(self, "db_path", None) else None,
                                   "generation_before": before[0], "generation_after": after[0],
                                   "signature_before": [str(part) for part in before[1]],
                                   "signature_after": [str(part) for part in after[1]]})
        except Exception as exc:
            record_failure(_failure_log, "recording the account dashboard re-read event", exc)

    def _read_dashboard(self) -> dict[str, Any]:
        return {
            "ok": True,
            "actual_account_engine_version": 32,
            "status": self.get_status(),
            "positions": self.get_positions(),
            "errors": self.get_errors(),
            "ledger_state": self.ledger_state(),
            "capital": self.get_capital(),
        }
