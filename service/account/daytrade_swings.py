"""抱著時怎麼走: how each 當沖 pair stood between its entry and its exit against how it ended -- the winners that were never
under water and those that came back, the losers that had been ahead and those that never were -- and what each of these
would have made left another way. How a pair ends is not known while it is held, so a way is always tried on all of them."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable, Iterable, Mapping

from service.account.accounting_core import AccountingCore
from service.account.daytrade_holding import STEPS, WAYS, Held
from service.account.daytrade_path import range_held
from service.account.daytrade_stops import SPREAD_TICKS, Trade, net_at, stop_price
from service.account.trade_metrics import metric_summary

# How far a pair went against its entry at the worst: (key, label, from, to) in 升降單位.
DEPTHS = (("spread", "1 Tick 以內", 0, SPREAD_TICKS), ("t3", "2～3 Tick", 2, 3), ("t5", "4～5 Tick", 4, 5), ("t10", "6～10 Tick", 6, 10), ("t20", "11～20 Tick", 11, 20), ("more", "超過 20 Tick", 21, None))
DEEPEST = 21
SIDES = (("all", "全部"), ("long", "多單"), ("short", "空單"))


@dataclass
class _Swing:
    trade: Trade
    depth: int      # 升降單位 against the entry at the worst, DEEPEST for any further
    worst: float    # its result closed at the worst and at the best price it stood at
    best: float
    kind: str       # daytrade_holding.KINDS
    tried: dict[str, list[float | None]]   # each way of leaving -> its result at each value, None where it stays as it was

    @property
    def dipped(self) -> bool: return self.depth > SPREAD_TICKS
    @property
    def ahead(self) -> bool: return self.best > 0
    @property
    def won(self) -> bool: return self.trade.profit > 0


def _swing(core: AccountingCore, trade: Trade, held: Held, on: dict[str, Any] | None) -> _Swing:
    prices = range_held(trade)
    worst, best = (min(prices), max(prices)) if trade.side > 0 else (max(prices), min(prices))
    depth = 0
    while depth < DEEPEST and (worst - stop_price(core, trade, depth + 1)) * trade.side <= 0:
        depth += 1
    tried = {way: [left.made if (left := held.left[way].get(value)) else None for value in values] for way, values in WAYS.items()}
    tried["longer"] = [None if on is None or made == round(trade.profit) else made for made in (on["held"] if on else [None] * len(STEPS))]
    return _Swing(trade, depth, net_at(core, trade, worst), net_at(core, trade, best), held.kind, tried)


def _tried(swings: list[_Swing]) -> dict[str, dict[str, list[int]]]:
    """These pairs left each way at each of its values: what they make, what that changes, how many it changes and how many win."""
    out = {}
    for way, values in (*WAYS.items(), ("longer", STEPS)):
        results = [[(item.trade.profit, item.tried[way][at]) for item in swings] for at in range(len(values))]
        made = lambda pairs: [actual if result is None else result for actual, result in pairs]
        out[way] = {"profit": [round(sum(made(pairs))) for pairs in results], "change": [round(sum(result - actual for actual, result in pairs if result is not None)) for pairs in results],
                    "count": [sum(result is not None for _actual, result in pairs) for pairs in results], "wins": [sum(value > 0 for value in made(pairs)) for pairs in results]}
    return out


def _figures(swings: list[_Swing]) -> dict[str, Any]:
    stats = metric_summary((Decimal(str(item.trade.profit)), item.trade.row["direction"], Decimal(str(item.trade.row["invested_amount"]))) for item in swings)
    number = lambda key: None if stats[key] is None else float(stats[key])
    return {"count": len(swings), "wins": stats["win_count"], "profit": round(sum(item.trade.profit for item in swings)), "pair_ids": [item.trade.id for item in swings],
            **{key: number(key) for key in ("win_rate", "avg_win", "avg_loss", "profit_loss_ratio")}}


def _side(swings: list[_Swing]) -> dict[str, Any]:
    average = lambda values: round(sum(values) / len(values)) if values else None

    def end(key: str, inside: Callable[[_Swing], bool], reached: Callable[[_Swing], float]) -> dict[str, Any]:
        found = [item for item in swings if inside(item)]
        alike = [item for item in swings if found and item.won == found[0].won]
        return {"key": key, **_figures(found), "share": len(found) / len(alike) if found else None, "average": average([item.trade.profit for item in found]), "reached": average([reached(item) for item in found]), "tried": _tried(found)}

    part = lambda key, inside: {"key": key, **_figures([item for item in swings if inside(item)])}
    return {
        **_figures(swings), "tried": _tried(swings),
        # How it ended and what came before; `share`: of the winners, or of the losers; `reached`: the average of the worst (a winner) or the best (a loser) on the way.
        "ends": [end("clean_win", lambda item: item.won and not item.dipped, lambda item: item.worst), end("dipped_win", lambda item: item.won and item.dipped, lambda item: item.worst),
                 end("first_ahead_loss", lambda item: not item.won and item.kind == "later", lambda item: item.best),
                 end("then_ahead_loss", lambda item: not item.won and item.kind != "later" and item.ahead, lambda item: item.best),
                 end("never_ahead", lambda item: not item.won and item.kind != "later" and not item.ahead, lambda item: item.best)],
        "ways": [part("clean", lambda item: not item.dipped), part("dipped", lambda item: item.dipped), part("ahead", lambda item: item.ahead), part("behind", lambda item: not item.ahead)],
        "depths": [{"label": label, **part(key, lambda item, low=low, high=high: low <= item.depth and (high is None or item.depth <= high))} for key, label, low, high in DEPTHS],
    }


def swings(core: AccountingCore, trades: Iterable[Trade], held: Mapping[int, Held], on: Mapping[int, dict[str, Any]]) -> dict[str, Any]:
    """`held`: read_held of every covered pair; `on`: held_on of every covered winner. `unseen`: the pairs in and out within one minute, whose way between is not known without the day's prints."""
    covered = [trade for trade in trades if trade.covered]
    seen = [_swing(core, trade, held[trade.id], on.get(trade.id)) for trade in covered if trade.span or trade.held]
    by_side: dict[str, list[_Swing]] = defaultdict(list, all=seen)
    for item in seen:
        by_side["short" if item.trade.short else "long"].append(item)
    return {"unseen": len(covered) - len(seen), "sides": [{"key": key, "label": label, **_side(by_side[key])} for key, label in SIDES]}
