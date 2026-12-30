"""被軋時怎麼做: the pairs that went `ticks` against their entry, and what each thing that could be done right then would
have made -- out, held on, as much again the same way, or turned round -- all looked at the same time later.

The same is told of every situation that could be seen at that minute (CONDITIONS): what each way made beyond simply
getting out."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping

from service.account.accounting_core import AccountingCore
from service.account.daytrade_entries import WINDOWS, moved_before, state_of
from service.account.daytrade_holding import Held, Left
from service.account.daytrade_path import left_at, moved_by, range_after
from service.account.daytrade_stops import BEST, SPREAD_TICKS, Bar, Trade, filled, moved_price, net_at, round_net

# How long after the squeeze it is looked at, in minutes; None is the close.
UNTIL: tuple[int | None, ...] = (15, 30, 60, None)
WAYS = ("stop", "hold", "add", "turn")
MOVED = (("with", "和你同方向"), ("flat", "沒什麼動"), ("against", "和你反方向"))
# What could be seen when the pair was squeezed: (key, label, its values).
CONDITIONS: tuple[tuple[str, str, tuple[tuple[str, str], ...]], ...] = (
    ("market_day", "大盤從開盤到那時", MOVED),
    ("market_recent", "大盤前 15 分鐘", MOVED),
    ("stock_day", "個股從開盤到那時", MOVED),
    ("speed", "進場多久就被軋", (("fast", "5 分以內"), ("middle", "5～30 分"), ("slow", "超過 30 分"))),
    ("ahead", "被軋之前", (("start", "還沒賺過"), ("later", "先賺過"))),
    ("side", "原本做的", (("long", "多單"), ("short", "空單"))),
    ("time", "什麼時候", (("open", "09:30 以前"), ("half", "09:30～10:00"), ("late", "10:00 以後"))),
)


@dataclass
class _Squeezed:
    trade: Trade
    minute: float
    price: float
    more: float     # what as much again costs a share
    made: list[dict[str, tuple[float, float]]]   # at each of UNTIL: way -> (its result, the worst it stood at)
    seen: dict[str, str]


def _moved(moved: float | None, limit: float, side: int) -> str | None:
    return None if moved is None else {"strong": "with", "flat": "flat", "weak": "against"}[state_of(moved * side, limit)]


def _seen(trade: Trade, minute: float, held: Held, index: list[Bar]) -> dict[str, str]:
    waited = minute - trade.start
    found: dict[str, str | None] = {
        "market_day": _moved(moved_before(index, minute), WINDOWS["day"]["market"], trade.side),
        "market_recent": _moved(moved_before(index, minute, WINDOWS["recent"]["minutes"]), WINDOWS["recent"]["market"], trade.side),
        "stock_day": _moved(moved_by(trade, minute=minute), WINDOWS["day"]["stock"], trade.side),
        "speed": "fast" if waited <= 5 else "middle" if waited <= 30 else "slow",
        "ahead": held.kind if held.kind in ("start", "later") else None,
        "side": "short" if trade.short else "long",
        "time": "open" if minute < 570 else "half" if minute < 600 else "late",
    }
    return {key: value for key, value in found.items() if value is not None}


def _squeezed(core: AccountingCore, trade: Trade, hit: Left, held: Held, index: list[Bar], slip: int) -> _Squeezed | None:
    minute, price = hit.minute, hit.sent
    after = range_after(trade, minute)
    if not after.when:
        return None
    out, made, side = hit.made, [], trade.side
    gets = lambda way, value: filled(core, trade.code, way, value, slip)
    keep = lambda value: net_at(core, trade, gets(side, value))
    # As much again is bought at the ask, on bars taken to be a 升降單位 above the bid the pair would be sold at.
    ask = left_at(trade, minute, -side) if trade.span else moved_price(core, trade.code, price, side, SPREAD_TICKS)
    more = gets(-side, ask)
    again = lambda value: round_net(core, trade.code, trade.qty, side, more, gets(side, value))
    turned = lambda value: out + round_net(core, trade.code, trade.qty, -side, hit.price, gets(-side, value))
    for until in UNTIL:
        count = after.until(None if until is None else minute + until)
        end = after.when[-1] if until is None else min(after.when[-1], minute + until)
        # Nothing traded by then: it still stands where it was.
        last, back = (left_at(trade, end), left_at(trade, end, -side)) if count else (price, ask if trade.span else price)
        reached = [price, *(after.furthest(side, 0, count) if count else ())]
        low, high = min(reached, key=lambda value: value * trade.side), max(reached, key=lambda value: value * trade.side)
        made.append({"stop": (out, out), "hold": (keep(last), keep(low)), "add": (keep(last) + again(last), keep(low) + again(low)),
                     "turn": (turned(back), turned(high))})
    return _Squeezed(trade, minute, price, more, made, _seen(trade, minute, held, index))


def _beyond(items: list[_Squeezed], at: int, way: str) -> dict[str, Any]:
    """What `way` made beyond getting out."""
    values = [(item.trade.date, item.made[at][way][0] - item.made[at]["stop"][0]) for item in items]
    dates = sorted({day for day, _value in values})
    middle, total = dates[len(dates) // 2] if dates else "", sum(value for _day, value in values)
    first = round(sum(value for day, value in values if day < middle))
    return {"extra": round(total), "average": round(total / len(values)) if values else None, "better": sum(value > 0 for _day, value in values),
            "without_best": round(sum(sorted(value for _day, value in values)[:-BEST])), "first_half": first, "second_half": round(total) - first}


def _way(items: list[_Squeezed], at: int, way: str) -> dict[str, Any]:
    results = [item.made[at][way] for item in items]
    return {"key": way, "profit": round(sum(result for result, _low in results)), "wins": sum(result > 0 for result, _low in results), "losses": sum(result < 0 for result, _low in results),
            "worst": round(min((result for result, _low in results), default=0)), "deepest": round(min((low for _result, low in results), default=0)), **_beyond(items, at, way)}


def _conditions(items: list[_Squeezed], at: int) -> list[dict[str, Any]]:
    out = []
    for key, label, values in CONDITIONS:
        rows = []
        for value, name in values:
            found = [item for item in items if item.seen.get(key) == value]
            rows.append({"key": value, "label": name, "count": len(found), "days": len({item.trade.date for item in found}), **{way: _beyond(found, at, way) for way in WAYS[1:]},
                         "pair_ids": [item.trade.id for item in found]})
        out.append({"key": key, "label": label, "values": rows})
    return out


def squeeze(core: AccountingCore, trades: Iterable[Trade], ticks: int, held: Mapping[int, Held], market: Callable[[str], list[Bar]], slip: int = 0) -> dict[str, Any]:
    """`late`: the pairs squeezed in the last minute of their day, with nothing left to look at."""
    hits = [(trade, held[trade.id].left["stop"].get(ticks)) for trade in sorted(trades, key=lambda trade: (trade.date, trade.entry or 0), reverse=True) if trade.covered]
    squeezed = [(trade, _squeezed(core, trade, hit, held[trade.id], market(trade.date), slip)) for trade, hit in hits if hit]
    items = [item for _trade, item in squeezed if item]
    mean = lambda values: round(sum(values) / len(values)) if values else None
    return {
        "ticks": ticks, "count": len(items), "late": len(squeezed) - len(items), "actual": round(sum(item.trade.profit for item in items)),
        "wins": sum(item.trade.profit > 0 for item in items), "pair_ids": [item.trade.id for item in items],
        "invested": mean([float(item.trade.row["invested_amount"]) for item in items]), "added": mean([item.more * item.trade.qty for item in items]),
        "until": [{"minutes": until, "ways": [_way(items, at, way) for way in WAYS], "conditions": _conditions(items, at)} for at, until in enumerate(UNTIL)],
        "trades": [{"id": item.trade.id, "minute": item.minute, "price": item.price, "made": [{way: round(result) for way, (result, _low) in made.items()} for made in item.made]} for item in items],
    }
