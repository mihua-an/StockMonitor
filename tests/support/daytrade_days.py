"""Day-traded pairs over days whose every minute is written by the test, and the 當沖 of them."""
from __future__ import annotations

from service.account.accounting_core import AccountingCore
from service.account.daytrade_course import course_of
from service.account.daytrade_holding import read_held, tried_at
from service.account.daytrade_review import DayPaths, moments, review
from service.account.daytrade_stops import Trade, rounds_by_day
from tests.support.paper_desk import make_desk

DAY = "2026-10-15"


def bars(*closes, start=540, spread=0.0):
    """One bar a minute from 09:00, each opening at the last close."""
    out, last = [], closes[0]
    for offset, close in enumerate(closes):
        out.append((start + offset, last, max(last, close) + spread, min(last, close) - spread, close))
        last = close
    return out


def clock(minute):
    """A trade's time as the ledger holds it: a whole minute is only that minute, a part of one names the second."""
    seconds = round(minute * 60)
    return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}" + ("" if isinstance(minute, int) else f":{seconds % 60:02d}")


def ledger_of(tmp_path, *trades):
    """`trades`: (day, code, side, entry minute, entry price, exit minute, exit price), 1,000 shares each."""
    _desk, ledger, _clock = make_desk(tmp_path)
    orders = []
    for number, (day, code, side, entry, entry_price, exit_, exit_price) in enumerate(trades):
        for part, action, minute, price in ((0, "買進" if side == "多" else "賣出", entry, entry_price), (1, "賣出" if side == "多" else "買進", exit_, exit_price)):
            orders.append({"order_id": f"T{number}-{part}", "trade_date": day, "code": code, "action": action,
                           "fills": [{"qty": 1000, "price": price}], "trade_time": clock(minute), "reasons": []})
    ledger.local_input.import_matched_orders(orders)
    return ledger


def tried_of(core, trades, slip=0):
    return tried_at(core, {trade.id: read_held(core, trade) for trade in trades if trade.covered}, slip)


def reviewed(tmp_path, trades, stocks, *, indexes=None, industries=None, views=None, stop=5, slip=0):
    pairs = ledger_of(tmp_path, *trades).get_realized(None, trade_type="當沖")
    paths = DayPaths({(day, code): path for (day, code), path in stocks.items()}, {(day, code): path for (day, code), path in (indexes or {}).items()})
    trades, core = [Trade(pair, paths.stocks.get((pair["realized_date"], pair["code"]), [])) for pair in pairs], AccountingCore()
    return {**review(trades, rounds_by_day(trades), paths, core=core, tried=tried_of(core, trades, slip), courses={trade.id: course_of(core, trade) for trade in trades if trade.covered}, industries=industries or {}, stop=stop), **moments(trades, paths, industries or {}, views or {})}


def count_of(groups):
    return {group["key"]: group["count"] for group in groups if group["count"]}
