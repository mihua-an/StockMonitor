"""What each 帳務中心 page shows, answered from the ledger: 首頁, 交易明細, 個股數據, 每日明細, 配對明細 and 資料檢查
(損益分布 is AccountAnalyticsService.get_daytrade_analysis).

Every filter, total, average and rate of those pages is computed here with trade_metrics' rules; the renderer selects
and formats. A ledger awaiting its rebuild answers `available: False` with why, never figures of the old tables.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation
from typing import Any, Callable, Iterable

from service.account.account_analytics_service import checked_market
from service.account.account_read_service import stock_name
from service.account.accounting_core import ZERO
from service.account.ledger_days import asked_days, checked_date
from service.account.trade_metrics import breakeven_rate, required_payoff

BUY, SELL = "買進", "賣出"
NORMAL, DAYTRADE = "一般", "當沖"

# A pair's kind as the pages filter it. 多單 / 空單 are a 當沖's direction.
PAIR_KINDS: dict[str, Callable[[dict[str, Any]], bool]] = {
    "all": lambda pair: True,
    "normal": lambda pair: pair["trade_type"] == NORMAL,
    "daytrade": lambda pair: pair["trade_type"] == DAYTRADE,
    "long": lambda pair: pair["trade_type"] == DAYTRADE and pair["direction"] == "多",
    "short": lambda pair: pair["trade_type"] == DAYTRADE and pair["direction"] == "空",
}
TRADE_KINDS = {"all": "", "normal": NORMAL, "daytrade": DAYTRADE}
TRADE_SIDES = {"all": "", "buy": BUY, "sell": SELL}
RESULTS = ("all", "win", "loss")
# The kinds beside each other on 個股數據 when one is chosen.
STOCK_COLUMNS = {"all": ("all", "normal", "daytrade", "long", "short"), "daytrade": ("daytrade", "long", "short")}
# 台股 prices of one day stay within 10% either side of the reference: the highest is at most 1.1 / 0.9 of the lowest.
TW_DAY_PRICE_RATIO = Decimal("1.23")


def _choice(name: str, value: Any, allowed: Iterable[str]) -> str:
    text = str(value or "all")
    if text not in allowed:
        raise ValueError(f"{name} must be one of {', '.join(allowed)}, not {text!r}")
    return text


def _within(day: str, start: str, end: str) -> bool:
    return (not start or day >= start) and (not end or day <= end)


class AccountViewsService:
    """The pages' reads over the ledger's own pairs, trades and legs (a mixin of AccountLedgerService: no state)."""

    # -- shared ------------------------------------------------------------------------------------------------
    def _view(self, market: Any, build: Callable[[str], dict[str, Any]], **echo: Any) -> dict[str, Any]:
        market = checked_market(market)
        state = self.ledger_state()
        base = {"ok": True, "market": market, **echo, "ledger_state": state}
        if state["state"] != "CURRENT":
            return {**base, "available": False}
        return {**base, "available": True, **build(market)}

    def _figures(self, pairs: list[dict[str, Any]]) -> dict[str, Any]:
        """The statistics of a set of pairs: trade_metrics.metric_summary, the two break-even figures and what they
        were charged."""
        figures = self._metric_summary(pairs)
        optional = lambda value: None if value is None else float(value)
        payoff, rate = figures["profit_loss_ratio"], figures["win_rate"]
        return {**figures,
                "breakeven_rate": optional(breakeven_rate(None if payoff is None else self._decimal(payoff))),
                "required_payoff": optional(required_payoff(None if rate is None else self._decimal(rate))),
                "cost": self._number(self._sum(pairs, "fee") + self._sum(pairs, "tax"))}

    def _sum(self, rows: Iterable[dict[str, Any]], field: str) -> Decimal:
        return sum((self._decimal(row[field]) for row in rows), ZERO)

    def _profit(self, pairs: Iterable[dict[str, Any]]) -> int | float:
        return self._number(self._sum(pairs, "profit"))

    @staticmethod
    def _grouped(rows: Iterable[dict[str, Any]], key: str) -> dict[str, list[dict[str, Any]]]:
        groups: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            groups.setdefault(str(row[key]), []).append(row)
        return groups

    @staticmethod
    def _matching_codes(query: str, rows: Iterable[dict[str, Any]]) -> set[str] | None:
        """The codes `query` finds among `rows`, as the App's product filter does (core/stock_match.js): the code starts
        with it, or the name holds it; the one stock alone when it is all there is to call it: its "code name", or the
        code of one without another name (every 美股). None for no query."""
        text = str(query or "").strip().upper()
        if not text:
            return None
        names = {str(row["code"]): str(row.get("name") or "") for row in rows}
        named = {code for code, name in names.items() if text == (code if name in ("", code) else f"{code} {name}").upper()}
        return named or {code for code, name in names.items() if code.upper().startswith(text) or text in name.upper()}

    def _ledger_trades(self, market: str) -> list[dict[str, Any]]:
        """Every trade of a market, newest first, with its 應收付, the shares held after it and whether another trade
        repeats it (same day, time, side, stock and fills). A trade without a time (一般 may have none) is its day's last."""
        in_order = sorted(reversed(self.get_raw_trades(None, market=market)), key=lambda trade: (trade["date"], not trade["time"], trade["time"]))
        held: dict[str, Decimal] = {}
        repeats: dict[tuple[str, ...], list[dict[str, Any]]] = {}
        for trade in in_order:
            code, qty = trade["code"], self._decimal(trade["qty"])
            held[code] = held.get(code, ZERO) + (qty if trade["action"] == BUY else -qty)
            trade["after_qty"] = self._number(held[code])
            trade["cash"] = None if trade["fee"] is None else self._number(self.accounting_core.trade_cash(
                trade["action"], *(self._decimal(trade[key]) for key in ("gross_amount", "fee", "tax"))))
            trade["repeated"] = False
            repeats.setdefault(tuple(str(trade[key]) for key in ("date", "time", "action", "code", "trade_info")), []).append(trade)
        for same in repeats.values():
            if len(same) > 1:
                for trade in same:
                    trade["repeated"] = True
        return in_order[::-1]

    # -- 首頁 --------------------------------------------------------------------------------------------------
    def get_overview(self, market: str, period: str = "all") -> dict[str, Any]:
        """首頁 of one market: today / this week / this month, and of `period` its figures, the cumulative curve, each
        kind's profit, the stocks by profit, the best and the worst pair; and each holding's last trade. `start` and
        `end` are the period's days."""
        start, end = asked_days(checked_market(market), period)

        def build(market: str) -> dict[str, Any]:
            pairs = [pair for pair in self.get_realized(None, market=market) if _within(pair["realized_date"], start, end)]
            with self._connection(caller="account.view.performance") as conn:
                performance = self.market_performance(conn)[market]
            curve, total = [], ZERO
            for day, rows in sorted(self._grouped(pairs, "realized_date").items()):
                profit = self._sum(rows, "profit")
                total += profit
                curve.append({"date": day, "profit": self._number(profit), "total": self._number(total)})
            kinds = [{"kind": kind, **self._figures(rows)} for kind in ("normal", "long", "short")
                     if (rows := [pair for pair in pairs if PAIR_KINDS[kind](pair)])]
            stocks = sorted(({"code": code, "name": rows[0]["name"], "profit": self._profit(rows), "count": len(rows)}
                             for code, rows in self._grouped(pairs, "code").items()), key=lambda item: (-item["profit"], item["code"]))
            by_profit = sorted(pairs, key=lambda pair: self._decimal(pair["profit"]))
            last: dict[str, dict[str, Any]] = {}
            for trade in self._ledger_trades(market):
                last.setdefault(trade["code"], trade)
            return {
                "realized": {key: self._number(performance[key]) for key in ("today", "week", "month")},
                "holding_cost": self._number(performance["holding_cost"]),
                "figures": self._figures(pairs), "curve": curve, "kinds": kinds, "stocks": stocks,
                "best": by_profit[-1] if by_profit and by_profit[-1]["profit"] > 0 else None,
                "worst": by_profit[0] if by_profit and by_profit[0]["profit"] < 0 else None,
                "last_trades": {row["code"]: last[row["code"]] for row in self.get_positions()
                                if row["market"] == market and row["code"] in last},
            }

        return self._view(market, build, period=period, start=start, end=end)

    # -- 每日明細 ----------------------------------------------------------------------------------------------
    def get_days(self, market: str) -> dict[str, Any]:
        """Every day with a trade, newest first (`profit` None: only bought or sold, nothing realized), each with the
        running totals up to it, and the profit of every month."""
        def build(market: str) -> dict[str, Any]:
            pairs = self._grouped(self.get_realized(None, market=market), "realized_date")
            settlement, normal_diff = self._daily_settlement_map(market), self._daily_normal_trade_map(market)
            with self._connection(caller="account.view.trade_days") as conn:
                counts = dict(conn.execute("SELECT trade_date, COUNT(*) FROM raw_trades WHERE market=? GROUP BY trade_date", (market,)).fetchall())
            running = {"normal": ZERO, "daytrade": ZERO}
            days, months = [], {}
            for day in sorted(set(counts) | set(pairs)):
                rows = pairs.get(day, [])
                part = {kind: self._sum((row for row in rows if keep(row)), "profit") for kind, keep in PAIR_KINDS.items()}
                for kind in running:
                    running[kind] += part[kind]
                months[day[:7]] = months.get(day[:7], ZERO) + part["all"]
                payoff = self._metric_summary([row for row in rows if PAIR_KINDS["daytrade"](row)])["profit_loss_ratio"]
                days.append({
                    "date": day, "trade_count": int(counts.get(day, 0)), "pair_count": len(rows),
                    "profit": self._number(part["all"]) if rows else None,
                    **{f"{kind}_profit": self._number(part[kind]) for kind in ("normal", "daytrade", "long", "short")},
                    "daytrade_payoff": payoff,
                    "settlement": self._number(settlement.get(day, ZERO)), "normal_trade_diff": self._number(normal_diff.get(day, ZERO)),
                    "normal_total": self._number(running["normal"]), "daytrade_total": self._number(running["daytrade"]),
                })
            return {"days": days[::-1], "months": [{"month": month, "profit": self._number(value)} for month, value in months.items()]}

        return self._view(market, build)

    def get_day(self, market: str, date: str) -> dict[str, Any]:
        """One day of one market: its trades (by trade date) and its realized pairs (by realized date) -- what 每日明細
        and 首頁's calendar show of the day chosen."""
        market, date = checked_market(market), checked_date(date)
        return {"ok": True, "market": market, "date": date,
                "trades": [trade for trade in self._ledger_trades(market) if trade["date"] == date],
                "pairs": self.get_realized(None, market=market, realized_date=date)}

    # -- 交易明細 ----------------------------------------------------------------------------------------------
    def get_trades(self, market: str, *, query: str = "", period: str = "all", start: str = "", end: str = "", kind: str = "all",
                   side: str = "all") -> dict[str, Any]:
        """A market's trades the filter keeps, newest first, with their totals; `stock` when the query names one stock,
        with the shares the ledger holds of it. `start` and `end` are the days asked for (ledger_days.asked_days)."""
        kind, side = _choice("kind", kind, TRADE_KINDS), _choice("side", side, TRADE_SIDES)
        start, end = asked_days(checked_market(market), period, start, end)

        def build(market: str) -> dict[str, Any]:
            trades = self._ledger_trades(market)
            codes = self._matching_codes(query, trades)
            items = [trade for trade in trades if (codes is None or trade["code"] in codes)
                     and _within(trade["date"], start, end)
                     and (kind == "all" or TRADE_KINDS[kind] in trade["trade_types"])
                     and (side == "all" or trade["action"] == TRADE_SIDES[side])]
            buys, sells = ([trade for trade in items if (trade["action"] == BUY) is bought] for bought in (True, False))
            total = lambda rows, *fields: self._number(sum((self._sum(rows, field) for field in fields), ZERO))
            stock = None
            if codes is not None and len(codes) == 1:
                newest = next(trade for trade in trades if trade["code"] in codes)
                stock = {"code": newest["code"], "name": newest["name"], "qty": newest["after_qty"]}
            return {"items": items, "stock": stock, "totals": {
                "count": len(items), "buy_qty": total(buys, "qty"), "sell_qty": total(sells, "qty"),
                "buy_amount": total(buys, "gross_amount"), "sell_amount": total(sells, "gross_amount"),
                "cost": total(items, "fee", "tax"), "cash": total(items, "cash")}}

        return self._view(market, build, start=start, end=end)

    def get_reconciliation(self, market: str, code: str, broker_qty: Any) -> dict[str, Any]:
        """The ledger's shares of a stock against the broker's: the difference, and the trades whose size explains it --
        one entered twice is its size, one entered on the wrong side is twice it."""
        try:
            broker = Decimal(str(broker_qty).replace(",", "").strip())
            if not broker.is_finite():
                raise InvalidOperation
        except InvalidOperation:
            raise ValueError("broker_qty must be a number") from None

        def build(market: str) -> dict[str, Any]:
            trades = [trade for trade in self._ledger_trades(market) if trade["code"] == code]
            held = self._decimal(trades[0]["after_qty"]) if trades else ZERO
            diff = held - broker
            suspects = [trade["trade_id"] for trade in trades if diff and trade["action"] == (BUY if diff > 0 else SELL)
                        and abs(diff) in (self._decimal(trade["qty"]), self._decimal(trade["qty"]) * 2)]
            return {"code": code, "ledger_qty": self._number(held), "difference": self._number(diff), "suspects": suspects}

        return self._view(market, build)

    # -- 配對明細 ----------------------------------------------------------------------------------------------
    def get_pairs(self, market: str, *, query: str = "", period: str = "all", start: str = "", end: str = "", kind: str = "all",
                  result: str = "all") -> dict[str, Any]:
        """A market's realized pairs the filter keeps, newest first, with their figures and the days asked for."""
        kind, result = _choice("kind", kind, PAIR_KINDS), _choice("result", result, RESULTS)
        start, end = asked_days(checked_market(market), period, start, end)

        def build(market: str) -> dict[str, Any]:
            pairs = self.get_realized(None, market=market)
            codes = self._matching_codes(query, pairs)
            items = [pair for pair in pairs if (codes is None or pair["code"] in codes) and PAIR_KINDS[kind](pair)
                     and _within(pair["realized_date"], start, end)
                     and (result == "all" or (pair["profit"] > 0 if result == "win" else pair["profit"] < 0))]
            return {"items": items, "figures": self._figures(items)}

        return self._view(market, build, start=start, end=end)

    # -- 個股數據 ----------------------------------------------------------------------------------------------
    def get_stocks(self, market: str, kind: str = "all", query: str = "") -> dict[str, Any]:
        """The stocks of a market `query` finds, each with its figures of `kind` (all: also one never sold), by profit."""
        kind = _choice("kind", kind, PAIR_KINDS)

        def build(market: str) -> dict[str, Any]:
            pairs = self.get_realized(None, market=market)
            groups = self._grouped((pair for pair in pairs if PAIR_KINDS[kind](pair)), "code")
            codes = set(groups) | (set(self._stock_ledger_stats(market)) if kind == "all" else set())
            securities = self._securities()
            items = [{"code": code, "name": stock_name(securities, market, code), **self._figures(groups.get(code, []))}
                     for code in codes]
            found = self._matching_codes(query, items)
            items = sorted((item for item in items if found is None or item["code"] in found), key=lambda item: (-item["total_profit"], item["code"]))
            return {"items": items, "has_daytrade": any(PAIR_KINDS["daytrade"](pair) for pair in pairs)}

        return self._view(market, build, kind=kind)

    def get_stock(self, market: str, code: str, kind: str = "all") -> dict[str, Any]:
        """One stock's page: what is held, the figures and amounts of `kind` beside its parts, its pairs and trades."""
        kind, code = _choice("kind", kind, PAIR_KINDS), str(code or "").strip()
        if not code:
            raise ValueError("a stock page is read for a code")

        def build(market: str) -> dict[str, Any]:
            every = self.get_realized(None, market=market, code=code)
            legs = self._stock_ledger_stats(market).get(code) or {}
            columns = []
            for column in STOCK_COLUMNS.get(kind, (kind,)):
                pairs = [pair for pair in every if PAIR_KINDS[column](pair)]
                amounts = self._stock_amounts(column, pairs, legs)
                if column == kind or pairs or (column == "normal" and amounts["buy_qty"]):
                    columns.append({"kind": column, **self._figures(pairs), **amounts})
            pairs = [pair for pair in every if PAIR_KINDS[kind](pair)]
            matched = {pair[key] for pair in pairs for key in ("buy_trade_id", "sell_trade_id")}
            trades = [trade for trade in self._ledger_trades(market) if trade["code"] == code and (
                kind == "all" or (trade["trade_id"] in matched if kind in ("long", "short") else TRADE_KINDS[kind] in trade["trade_types"]))]
            position = legs.get("position") or {}
            return {"code": code, "name": stock_name(self._securities(), market, code), "columns": columns, "pairs": pairs, "trades": trades,
                    "position": {key: self._number(position.get(key, ZERO)) for key in ("qty", "cost_amount", "avg_cost")}}

        return self._view(market, build, kind=kind)

    def _stock_amounts(self, kind: str, pairs: list[dict[str, Any]], legs: dict[str, Any]) -> dict[str, Any]:
        """What was bought and sold of a stock. 一般 and 當沖 come from the ledger's legs (what is still held included);
        多單 / 空單 are a direction of pairs, which legs do not have."""
        fields = ("buy_qty", "sell_qty", "buy_amount", "sell_amount", "fee", "tax")
        if kind in ("long", "short"):
            source = {"buy_qty": "qty", "sell_qty": "qty"}
            values = {field: self._sum(pairs, source.get(field, field)) for field in fields}
        else:
            parts = [legs[key] for key in (("normal", "daytrade") if kind == "all" else (kind,)) if key in legs]
            values = {field: sum((part[field] for part in parts), ZERO) for field in fields}
        average = lambda side: self._number(values[f"{side}_amount"] / values[f"{side}_qty"]) if values[f"{side}_qty"] else None
        return {**{field: self._number(value) for field, value in values.items()}, "buy_avg": average("buy"), "sell_avg": average("sell")}

    # -- 資料檢查 ----------------------------------------------------------------------------------------------
    def get_checks(self, market: str) -> dict[str, Any]:
        """What in a market's trades looks wrong: trades the rebuild refused, stocks short at a day's end, repeated
        trades, one day's prices further apart than the 台股 limits allow, and 當沖 without a time."""
        def build(market: str) -> dict[str, Any]:
            trades = self._ledger_trades(market)
            day_stock: dict[tuple[str, str], list[dict[str, Any]]] = {}
            for trade in trades:
                day_stock.setdefault((trade["date"], trade["code"]), []).append(trade)
            closing = [rows[0] for rows in day_stock.values()]
            repeated = [trade for trade in trades if trade["repeated"]]
            apart = []
            if market == "台股":
                for rows in day_stock.values():
                    prices = [self._decimal(row["avg_price"]) for row in rows if row["avg_price"]]
                    if prices and max(prices) > min(prices) * TW_DAY_PRICE_RATIO:
                        apart.extend(rows)
            untimed = [trade for trade in trades if DAYTRADE in trade["trade_types"] and not trade["time"]]
            short = [trade for trade in closing if trade["after_qty"] < 0]
            groups = {tuple(str(trade[key]) for key in ("date", "time", "action", "code", "trade_info")) for trade in repeated}
            return {"trade_count": len(trades), "checks": [
                {"id": "short", "count": len(short), "trades": short},
                {"id": "repeated", "count": len(groups), "trades": repeated},
                {"id": "price", "count": len(apart), "trades": apart},
                {"id": "time", "count": len(untimed), "trades": untimed}]}

        return self._view(market, build)
