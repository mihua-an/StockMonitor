"""When a 當沖 pair is left: at a stop, at a profit, on its way back from one, some minutes after its entry -- only when it is losing then, or in any case -- or
once it has been under water that long without coming back; and what the winners would have made had they been held on
after the exit. All are rules that could be followed: when to act is told by what was known then, not by how the pair
ended."""
from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass, replace
from statistics import median
from typing import Any, Callable, Iterable, Mapping, NamedTuple

from service.account.accounting_core import AccountingCore
from service.account.daytrade_course import Course, stood_ahead
from service.account.daytrade_path import Hit, hits_of, left_at, left_later, prices_held, range_after, turned_after
from service.account.daytrade_stops import BEST, REVERSE_ENDS, SPREAD_TICKS, STOP_CHOICES, Trade, filled, net_at, stop_price

# The minutes of the page's time bar; None is until the close.
MINUTES: tuple[int, ...] = (1, 3, *range(5, 125, 5), 150, 180, 240)
STEPS: tuple[int | None, ...] = (*MINUTES, None)
# How long a pair was really held: (key, label, up to this many minutes).
HELD = (("short", "15 分以內", 15), ("middle", "15～60 分", 60), ("long", "超過 1 小時", None))
# A stop by what is lost of the money put in, in hundredths of a percent.
PERCENTS = tuple(range(50, 525, 25))
# The ways of leaving, each with the values it can take: in 升降單位, `stop` against the entry, `take` ahead of it,
# `trail` back from its best once it was as many ahead, and `back` at the entry again once it was that far ahead; the others in minutes --
# `losing` and `any` from the entry, those losing then or all still held, `notyet` those that had not come to a profit (daytrade_course.stood_ahead) by then; `under` from when the pair went under water, those
# that have not come back since.
WAYS: dict[str, tuple[int, ...]] = {"stop": STOP_CHOICES, "percent": PERCENTS, "take": STOP_CHOICES, "trail": STOP_CHOICES, "back": STOP_CHOICES, "losing": MINUTES, "notyet": MINUTES, "under": MINUTES, "any": MINUTES}
# How a pair came to be under water, known as it happens: before it was ever ahead, or after. A loser that was neither
# (`still`) lost no more than trading costs.
KINDS = (("start", "一開始就賠"), ("later", "先賺過才賠"), ("still", "幾乎沒動"))


# How the other side taken at a stop can end for someone who does not know when the pair was really closed (REVERSE_ENDS).
TURNS = ("stop", "close", "flip")


def held_band(trade: Trade) -> str:
    return next(key for key, _label, most in HELD if most is None or trade.closed - trade.opened <= most)


def held_on(core: AccountingCore, trade: Trade, slip: int = 0) -> dict[str, Any]:
    """The pair at each step after its exit: closed there, and the most and the least it stood at on the way (its real
    exit among them)."""
    after, made = range_after(trade, trade.over), {"held": [], "best": [], "worst": []}
    best, worst, seen = trade.exit_price, trade.exit_price, 0
    net, actual = lambda value: round(net_at(core, trade, value)), round(trade.profit)
    for step in STEPS:
        end = after.until(None if step is None else trade.over + step)
        if end > seen:
            least, most = after.furthest(trade.side, seen, end)
            best, worst, seen = max(best, most, key=lambda at: at * trade.side), min(worst, least, key=lambda at: at * trade.side), end
        later = left_later(trade, step)
        made["held"].append(net(filled(core, trade.code, trade.side, later[1], slip)) if later else actual)
        made["best"].append(max(net(best), actual) if seen else actual)
        made["worst"].append(min(net(worst), actual) if seen else actual)
    return {"id": trade.id, **made}


class Left(NamedTuple):
    """A pair left before its exit: when, the price it was filled at, what it made, and the price it was sent at."""
    minute: float
    price: float
    made: float
    sent: float


@dataclass
class Held:
    """A pair minute by minute: for each way and value, where it would have been left (absent: it stays as it was)."""
    trade: Trade
    left: dict[str, dict[int, Left]]
    kind: str            # one of KINDS, "" for a winner that was never under water
    under: float | None  # minutes from the entry until it first was
    further: "Held | None"   # a winner that is not sold when it was, to the close; None when the day had nothing after


def read_held(core: AccountingCore, trade: Trade) -> Held:
    """`trade` must be covered; every order filled at the price it was sent at."""
    prices, line, made = prices_held(trade), stop_price(core, trade, SPREAD_TICKS), {}

    def net(price: float) -> float:
        if price not in made:
            made[price] = net_at(core, trade, price)
        return made[price]

    sunk = lambda price: (price - line) * trade.side < 0
    kind, ahead, first = "", False, None
    for minute, price in [*prices, (trade.over, trade.exit_price)]:
        if sunk(price):
            kind, first = "later" if ahead else "start", minute - trade.start
            break
        ahead = ahead or net(price) > 0
    if not kind and trade.profit <= 0:
        kind = "later" if ahead else "still"
    later = trade.kept_on() if trade.profit > 0 and left_later(trade, None) else None
    return Held(trade, _ways(core, trade, prices, sunk, net), kind, first, later and Held(later, _ways(core, later, prices_held(later), sunk, net), "", None, None))


def _ways(core: AccountingCore, trade: Trade, prices: list[Hit], sunk: Callable[[float], bool], net: Callable[[float], float]) -> dict[str, dict[int, Left]]:
    spells: list[tuple[float, float]] = []   # each time under water: from when until it came back, or was out
    since = None
    for minute, price in prices:
        if sunk(price):
            since = minute if since is None else since
        elif since is not None:
            spells.append((since, minute))
            since = None
    if since is not None:
        spells.append((since, trade.over))
    left = lambda minute, price: Left(minute, price, net(price), price)
    ways = {way: {ticks: left(*hit) for ticks, hit in hits.items() if ticks in STOP_CHOICES} for way, hits in hits_of(core, trade)._asdict().items()}
    ways.update({way: {} for way in WAYS if way not in ways})
    whens = [minute for minute, _price in prices]
    put_in, worst = float(trade.row["invested_amount"]), [(minute, net(price)) for minute, price in prices]
    for percent in PERCENTS:
        reached = next((minute for minute, value in worst if value <= -percent / 10_000 * put_in), None)
        if reached is not None:
            ways["percent"][percent] = left(reached, left_at(trade, reached))
    ahead = stood_ahead([(minute - trade.start, value) for minute, value in worst], trade.over - trade.start)
    for step in MINUTES:
        at = trade.start + step
        if at < trade.over and prices:
            ways["any"][step] = left(at, left_at(trade, at))
            if (prices[bisect_right(whens, at) - 1][1] - trade.entry_price) * trade.side < 0:
                ways["losing"][step] = ways["any"][step]
            if ahead is None or ahead > step:
                ways["notyet"][step] = ways["any"][step]
        spell = next((start for start, end in spells if start + step < end), None)
        if spell is not None:
            ways["under"][step] = left(spell + step, left_at(trade, spell + step))
    return ways


@dataclass
class Tried:
    """The covered pairs left other ways, their orders filled `slip` 升降單位 worse than sent (daytrade_stops.SLIPS)."""
    slip: int
    held: dict[int, Held]
    on: dict[int, dict[str, Any]]                    # held_on of every winner
    turned: dict[tuple[int, int, str], list[Hit]]    # pair, stop, one of REVERSE_ENDS -> turned_after; absent when there is none
    further: dict[tuple[int, int, str], list[Hit]]   # the same of a winner not sold when it was, for TURNS

    def stopped_at(self, trade: Trade, ticks: int) -> float | None:
        left = self.held[trade.id].left["stop"].get(ticks)
        return left.made if left else None

    def turned_at(self, trade: Trade, ticks: int, end: str) -> list[Hit]:
        return self.turned.get((trade.id, ticks, end), [])


def _at_slip(core: AccountingCore, held: Held, slip: int) -> Held:
    trade = held.trade

    def again(left: Left) -> Left:
        got = filled(core, trade.code, trade.side, left.sent, slip)
        return Left(left.minute, got, net_at(core, trade, got), left.sent)

    # A profit is taken by an order waiting at its price: that one is not filled worse.
    return replace(held, further=held.further and _at_slip(core, held.further, slip), left={way: values if way == "take" else {value: again(left) for value, left in values.items()} for way, values in held.left.items()})


def tried_at(core: AccountingCore, held: Mapping[int, Held], slip: int = 0) -> Tried:
    """`held`: read_held of every covered pair."""
    at = {pair_id: _at_slip(core, item, slip) for pair_id, item in held.items()} if slip else dict(held)

    def turned(items: Iterable[Held], ends: tuple[str, ...]) -> dict[tuple[int, int, str], list[Hit]]:
        out = {}
        for item in items:
            for ticks, left in item.left["stop"].items():
                made = {end: turned_after(core, item.trade, ticks, (left.minute, left.price), end, slip) for end in ends if end != "stop"}
                made["stop"] = made["flip"][:1]   # turning again and again begins with the holding that is only stopped
                out.update({(item.trade.id, ticks, end): legs for end, legs in made.items() if legs})
        return out

    return Tried(slip, at, {pair_id: held_on(core, item.trade, slip) for pair_id, item in at.items() if item.trade.profit > 0}, turned(at.values(), REVERSE_ENDS), turned((item.further for item in at.values() if item.further), TURNS))


def _change(changed: list[tuple[Trade, float]]) -> dict[str, Any]:
    values = sorted(value for _trade, value in changed)
    return {"change": round(sum(values)), "without_best": round(sum(values[:-BEST]))}


def _leaving(pairs: list[Held], way: str, courses: Mapping[int, Course]) -> list[dict[str, Any]]:
    """The pairs of one group left one way at each of its values, against what they really made: what leaving bettered and
    what it worsened, and how many the stock put ahead again before the close."""
    dates = sorted({item.trade.date for item in pairs})
    actual, middle, rows = sum(item.trade.profit for item in pairs), dates[len(dates) // 2] if dates else "", []
    for step in WAYS[way]:
        chosen = [(item.trade, left.made - item.trade.profit) for item in pairs if (left := item.left[way].get(step))]
        part = lambda won: [(trade, value) for trade, value in chosen if (trade.profit > 0) == won]
        side = lambda better: [(trade, value) for trade, value in chosen if (value > 0 if better else value < 0)]
        again = [item.trade for item in pairs if (left := item.left[way].get(step)) and (last := courses[item.trade.id].last_up) is not None and last > left.minute - item.trade.start]
        figures = lambda found: {"count": len(found), "change": round(sum(value for _trade, value in found)), "pair_ids": [trade.id for trade, _value in found]}
        change = _change(chosen)
        first = round(sum(value for trade, value in chosen if trade.date < middle))
        rows.append({"value": step, "count": len(chosen), "profit": round(actual + change["change"]), **change, "first_half": first, "second_half": change["change"] - first,
                     "better": figures(side(True)), "worse": figures(side(False)), "again": {"count": len(again), "pair_ids": [trade.id for trade in again]},
                     "by_actual": {key: figures(part(won)) for key, won in (("win", True), ("loss", False))}})
    return rows


def _group(key: str, label: str, pairs: list[Held], courses: Mapping[int, Course], *, known: tuple[str, ...] = ()) -> dict[str, Any]:
    """`known`: the ways in which a pair is known to be of the group by the time it is left. In the others the rule can only
    be followed for `all`."""
    return {"key": key, "label": label, "known": list(known), "count": len(pairs), "wins": sum(item.trade.profit > 0 for item in pairs),
            "actual": round(sum(item.trade.profit for item in pairs)), "ways": {way: _leaving(pairs, way, courses) for way in WAYS}}


def _lost(pairs: list[Held]) -> dict[str, Any]:
    """The losing pairs by how they came to lose; `after`: the median of the minutes until they first were under water."""
    losers, kinds = [item for item in pairs if item.trade.profit <= 0], []
    for key, label in KINDS:
        found = [item for item in losers if item.kind == key]
        after = [item.under for item in found if item.under is not None]
        kinds.append({"key": key, "label": label, "count": len(found), "profit": round(sum(item.trade.profit for item in found)),
                      "after": median(after) if after else None, "pair_ids": [item.trade.id for item in found]})
    return {"count": len(losers), "kinds": kinds}


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def minutes_held(trades: list[Trade]) -> dict[str, float | None]:
    """How long the pairs were really held: on average, and the one in the middle."""
    held = [trade.over - trade.start for trade in trades]
    return {"average": _mean(held), "middle": median(held) if held else None}


def _longer(trades: list[Trade], on: Mapping[int, dict[str, Any]], key: str, label: str) -> dict[str, Any]:
    """The winners of one side held on after their exit, at each of STEPS."""
    rows = []
    for index, step in enumerate(STEPS):
        total = lambda name: sum(on[trade.id][name][index] for trade in trades)
        results = [(trade, on[trade.id]["held"][index] - trade.profit) for trade in trades]
        rows.append({"minutes": step, "held": _mean([left_later(trade, step)[0] - trade.start if left_later(trade, step) else trade.over - trade.start for trade in trades]), "profit": total("held"), "best": total("best"), "worst": total("worst"), **_change(results),
                     "better": sum(value > 0 for _trade, value in results), "less": sum(value < 0 for _trade, value in results),
                     "turned": sum(on[trade.id]["held"][index] <= 0 for trade in trades)})
    return {"key": key, "label": label, "count": len(trades), "actual": round(sum(trade.profit for trade in trades)), "held": minutes_held(trades), "rows": rows}


def holding(trades: Iterable[Trade], held: Mapping[int, Held], on: Mapping[int, dict[str, Any]], courses: Mapping[int, Course]) -> dict[str, Any]:
    """`held`: read_held of every covered pair; `on`: held_on of every covered winner; `courses`: course_of every covered pair."""
    ordered = sorted((trade for trade in trades if trade.covered), key=lambda trade: (trade.date, trade.entry), reverse=True)
    winners = [trade for trade in ordered if trade.profit > 0]
    pairs = [held[trade.id] for trade in ordered]
    # A long and a short run on differently: they are never added up.
    return {"longer": {"steps": list(STEPS), "sides": [_longer([trade for trade in winners if trade.short == short], on, key, label) for key, label, short in (("long", "多單", False), ("short", "空單", True))],
                       "trades": [on[trade.id] for trade in winners]},
            "lost": _lost(pairs),
            "cut": [_group("all", "全部", pairs, courses, known=tuple(WAYS)),
                    *(_group(key, label, [item for item in pairs if held_band(item.trade) == key], courses) for key, label, _most in HELD),
                    *(_group(key, label, [item for item in pairs if item.kind == key], courses, known=("stop", "percent", "under")) for key, label in KINDS[:2])]}
