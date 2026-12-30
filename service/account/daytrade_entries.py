"""When the 當沖 pairs were entered -- how strong 大盤 and the stock were by then -- and where the price went after,
whatever the exit was: an entry is judged by what followed it, not by what was made of it.

Everything before an entry is read up to the minute before it; a move after one is measured from the fill, in the
direction of the pair (above 0: the way it was bet).
"""
from __future__ import annotations

from collections import defaultdict
from typing import Any, Callable, Iterable

from service.account.daytrade_path import moved_by, traded_at
from service.account.daytrade_stops import Bar, Trade

# 變強 / 變弱 beyond these, for 大盤 and for the stock: over the day so far, and over the last minutes.
WINDOWS = {"day": {"minutes": None, "market": 0.0025, "stock": 0.01}, "recent": {"minutes": 15, "market": 0.001, "stock": 0.005}}
STATES = (("strong", "變強"), ("flat", "沒明顯變化"), ("weak", "變弱"))
# How far after the entry it is looked at, in minutes, and at the close.
AFTER_MINUTES = (5, 15, 30, 60)


def moved_before(bars: list[Bar], entry: int, minutes: int | None = None) -> float | None:
    """How far a path went by the end of the minute before `entry`: from the day's open, or over the last `minutes`."""
    seen = [bar for bar in bars if bar[0] < entry]
    if not seen or not seen[0][1]:
        return None
    start = seen[0][1] if minutes is None else next((bar[4] for bar in reversed(seen) if bar[0] < entry - minutes), seen[0][1])
    return seen[-1][4] / start - 1


def state_of(moved: float, limit: float) -> str:
    return "strong" if moved > limit else "weak" if moved < -limit else "flat"


def _moves(trade: Trade) -> dict[int | str, float]:
    """The move after the entry at each minute 0..60 the session still had, and at the close."""
    to = lambda price: (price / trade.entry_price - 1) * trade.side
    moves: dict[int | str, float] = {"close": to(trade.bars[-1][4])}
    for step in range(AFTER_MINUTES[-1] + 1):
        if trade.start + step > trade.bars[-1][0]:
            break
        moves[step] = to(traded_at(trade, trade.start + step))
    return moves


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def _after(trades: list[Trade], moves: dict[int, dict[int | str, float]], key: int | str) -> dict[str, Any]:
    by_day: dict[str, list[float]] = defaultdict(list)
    for trade in trades:
        if key in moves[trade.id]:
            by_day[trade.date].append(moves[trade.id][key])
    values = [value for day in by_day.values() for value in day]
    return {"at": key, "count": len(values), "move": _mean(values), "right": sum(value > 0 for value in values) / len(values) if values else None}


def entries(trades: Iterable[Trade], market: Callable[[str], list[Bar]]) -> dict[str, Any]:
    """多單 and 空單 apart, each: what 大盤 (`market(date)`) and the stock had done by the entry, and what followed."""
    known = [trade for trade in trades if trade.covered]
    moves = {trade.id: _moves(trade) for trade in known}

    def group(chosen: list[Trade]) -> dict[str, Any]:
        return {"count": len(chosen), "profit": round(sum(trade.profit for trade in chosen)), "wins": sum(trade.profit > 0 for trade in chosen),
                "close_move": _mean([moves[trade.id]["close"] for trade in chosen]), "pair_ids": [trade.id for trade in chosen]}

    def window(chosen: list[Trade], rule: dict[str, Any]) -> dict[str, Any]:
        cells: dict[tuple[str, str], list[Trade]] = defaultdict(list)
        for trade in chosen:
            index, stock = moved_before(market(trade.date), trade.entry, rule["minutes"]), moved_by(trade, rule["minutes"])
            if index is not None and stock is not None:
                cells[(state_of(index, rule["market"]), state_of(stock, rule["stock"]))].append(trade)
        return {"count": sum(map(len, cells.values())),
                "cells": [[group(cells[(index, stock)]) if cells.get((index, stock)) else None for stock, _label in STATES] for index, _label in STATES]}

    sides = []
    for key, short in (("long", False), ("short", True)):
        chosen = [trade for trade in known if trade.short == short]
        # One line of the same pairs all the way: those with the whole hour after them.
        whole = [trade for trade in chosen if AFTER_MINUTES[-1] in moves[trade.id]]
        cost = sum(float(trade.row["buy_fee"]) + float(trade.row["sell_fee"]) + float(trade.row["tax"]) for trade in chosen)
        sides.append({
            "key": key, **group(chosen), "cost": round(cost), "before_cost": round(sum(trade.profit for trade in chosen) + cost),
            "after": [_after(chosen, moves, at) for at in (*AFTER_MINUTES, "close")],
            "path": [_mean([moves[trade.id][step] for trade in whole]) for step in range(AFTER_MINUTES[-1] + 1)] if whole else [], "path_count": len(whole),
            "windows": {name: window(chosen, rule) for name, rule in WINDOWS.items()},
        })
    return {"rules": WINDOWS, "states": [label for _key, label in STATES], "sides": sides}
