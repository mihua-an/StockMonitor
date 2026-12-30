"""大賠單: the holdings that lost most, each with everything known of it in one place -- the kind of day it was entered in, how
far the stock and 大盤 had gone just before, which way it set off, whether more was added and when, what a stop would have
made -- and how often each of these is met among them against among every holding.

A holding is a daytrade_stops.Round: what was added to a trade lost its money together with it."""
from __future__ import annotations

from collections import defaultdict
from typing import Any, Iterable, Mapping

from service.account.daytrade_boards import MOVES, SHAPES, Board
from service.account.daytrade_course import FIRST, Course
from service.account.daytrade_entries import WINDOWS, moved_before, state_of
from service.account.daytrade_holding import Tried
from service.account.daytrade_path import moved_by
from service.account.daytrade_stops import STOP_CHOICES, Bar, Round, Trade
from service.account.trade_metrics import ENTRY_TIME_BANDS, entry_band

COUNTS = (5, 10, 20, 30)
# The minutes just before the entry that are looked at.
BEFORE = (5, 15, 30)
WITH = (("with", "和你同方向"), ("flat", "平盤"), ("against", "和你反方向"))
RECENT = (("with", "正往你的方向走"), ("flat", "沒什麼動"), ("against", "正往反方向走"))
ADDED = (("none", "沒加碼"), ("losing", "賠錢時加碼"), ("ahead", "沒賠時加碼"))
TRAITS: tuple[tuple[str, str, tuple[tuple[str, str], ...]], ...] = (
    *((key, f"進場時的{label}", WITH) for key, label, _limits in MOVES), ("recent", f"進場前 {WINDOWS['recent']['minutes']} 分鐘的個股", RECENT),
    ("first", "一進場", FIRST), ("added", "加碼", ADDED), ("time", "進場時間", tuple((label, label) for label, _low, _high in ENTRY_TIME_BANDS)), ("side", "做的方向", (("long", "多單"), ("short", "空單"))))


def _added(item: Round) -> list[dict[str, Any]]:
    """What was bought (a short: sold) after the first entry, and whether the holding stood under its average price then.
    Several pairs of one order are one entry."""
    orders: dict[tuple[float, float], float] = defaultdict(float)
    for trade in item.trades:
        orders[(trade.opened, trade.entry_price)] += trade.qty
    held, cost, side, out = 0.0, 0.0, item.trades[0].side, []
    for (minute, price), qty in sorted(orders.items()):
        if held and minute > item.opened:
            out.append({"minute": minute, "price": price, "lots": qty / 1000, "losing": (price - cost / held) * side < 0})
        held, cost = held + qty, cost + price * qty
    return out


def _along(moved: float | None, limit: float, side: int) -> str | None:
    return None if moved is None else {"strong": "with", "flat": "flat", "weak": "against"}[state_of(moved * side, limit)]


def _traits(item: Round, added: list[dict[str, Any]], boards: Mapping[int, Board], courses: Mapping[int, Course]) -> dict[str, str]:
    first = min(item.trades, key=lambda trade: (trade.opened, trade.id))
    board, course = boards[first.id], courses.get(first.id)
    found: dict[str, str | None] = {key: _along(board.moved["entry"][key], limits[0], first.side) for key, _label, limits in MOVES}
    found["recent"] = _along(moved_by(first, WINDOWS["recent"]["minutes"]), WINDOWS["recent"]["stock"], first.side) if first.covered else None
    found["first"] = course.first if course else None
    found["added"] = "losing" if any(more["losing"] for more in added) else "ahead" if added else "none"
    found["time"] = entry_band(first.entry)
    found["side"] = "short" if first.short else "long"
    return {key: value for key, value in found.items() if value is not None}


def _told(item: Round, added: list[dict[str, Any]], boards: Mapping[int, Board], courses: Mapping[int, Course], market: list[Bar], tried: Tried, ticks: int) -> dict[str, Any]:
    first = min(item.trades, key=lambda trade: (trade.opened, trade.id))
    board, course, covered = boards[first.id], courses.get(first.id), [trade for trade in item.trades if trade.covered]
    stopped = [(trade, made) for trade in covered if (made := tried.stopped_at(trade, ticks)) is not None]
    return {**item.wire(), "date": first.date, "moved": board.moved["entry"], "closed": board.moved["close"], "shape": {key: SHAPES[shape] for key, shape in board.shapes.items()},
            "before": [{"minutes": minutes, "stock": moved_by(first, minutes) if first.covered else None, "market": moved_before(market, first.entry, minutes)} for minutes in BEFORE],
            "first": course.first if course else None, "added": added,
            "stop": {"count": len(stopped), "change": round(sum(made - trade.profit for trade, made in stopped))} if covered else None}


def big_losses(trades: Iterable[Trade], days: Mapping[str, list[Round]], boards: Mapping[int, Board], courses: Mapping[int, Course], market: Mapping[str, list[Bar]], tried: Tried,
               count: int = 10, ticks: int = 5) -> dict[str, Any]:
    """The `count` holdings of `days` (rounds_by_day of `trades`) that lost most, the largest first; `ticks`: the stop tried on them."""
    if count not in COUNTS:
        raise ValueError(f"count must be one of {COUNTS}, not {count!r}")
    if ticks not in STOP_CHOICES:
        raise ValueError(f"stop must be one of {STOP_CHOICES}, not {ticks!r}")
    every = [item for rounds in days.values() for item in rounds]
    lost = sorted((item for item in every if item.profit < 0), key=lambda item: item.profit)
    big, added = lost[:count], {id(item): _added(item) for item in every}
    traits = {id(item): _traits(item, added[id(item)], boards, courses) for item in every}

    def among(items: list[Round], key: str, value: str) -> dict[str, Any]:
        known, found = [item for item in items if key in traits[id(item)]], [item for item in items if traits[id(item)].get(key) == value]
        return {"of": len(known), "count": len(found), "profit": round(sum(item.profit for item in found)), "pair_ids": [pair_id for item in found for pair_id in item.ids]}

    return {
        "counts": list(COUNTS), "count": count, "ticks": ticks, "holdings": len(every), "losing": len(lost), "untimed": sum(not trade.timed for trade in trades),
        "lost": round(sum(item.profit for item in lost)), "big": round(sum(item.profit for item in big)), "profit": round(sum(item.profit for item in every)),
        "traits": [{"key": key, "label": label, "values": [{"key": value, "label": name, "big": among(big, key, value), "every": among(every, key, value)} for value, name in values]} for key, label, values in TRAITS],
        "rounds": [_told(item, added[id(item)], boards, courses, market.get(item.trades[0].date, []), tried, ticks) for item in big],
    }
