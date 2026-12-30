"""What a 當沖 pair met on its way: when a stop, a profit or a fall from its best was reached, and the price it was left at --
print by print where the day's prints are held (daytrade_ticks.py), else on its 1-minute bars.

An order that gets out at once sells at the best bid (a short: buys at the best ask). A stop of N 升降單位 is reached when the
N-th price under a long's entry has become the best ask: the bid is then a 升降單位 further, and that is what it gets. On
bars, which know no bid or ask, that is when the price under the N-th first traded. A profit is an order that waits at its
price behind the others there: it is filled once that price has been bought up, not when it is first touched. Inside one bar the order of what
happened is not known: a price that may have come first counts only when the bar's open or close says so."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from typing import Callable, NamedTuple

from service.account.accounting_core import AccountingCore
from service.account.daytrade_stops import REACTION_MINUTES, SLIPS, SPREAD_TICKS, STOP_CHOICES, Trade, ahead_price, moved, moved_price, round_net, stop_price

Hit = tuple[float, float]   # when (minutes of the day), and the price got there
# How far stops are looked for: the choices, and what a real exit may be beyond one and still have kept to it.
STOP_LEVELS = STOP_CHOICES[-1] + SLIPS[-1] + 1


class Hits(NamedTuple):
    """Each way of leaving, by its 升降單位: absent when it was never reached before the pair was over."""
    stop: dict[int, Hit]     # against the entry
    take: dict[int, Hit]     # ahead of it: an order waiting at that price, filled
    trail: dict[int, Hit]    # back from the best, once it had stood as many ahead: never out under the entry but by a gap
    back: dict[int, Hit]     # at the entry again, once it had stood as many ahead


def hits_of(core: AccountingCore, trade: Trade) -> Hits:
    if trade.hits is None:
        trade.hits = _by_print(core, trade) if trade.span else _by_bar(core, trade)
    return trade.hits


def _by_print(core: AccountingCore, trade: Trade) -> Hits:
    day, side, entry, (first, last) = trade.ticks, trade.side, trade.entry_price, trade.span
    downs, ups = [stop_price(core, trade, ticks) for ticks in range(1, STOP_LEVELS + 1)], [ahead_price(core, trade, ticks) for ticks in STOP_CHOICES]
    hits, best, ahead, fallen, returned = Hits({}, {}, {}, {}), entry, 0, 0, 0
    other, own = (day.ask, day.bid) if side > 0 else (day.bid, day.ask)
    for index in range(first + 1, last):
        when, price, gone = day.at[index], day.last[index], other[index]
        while gone and len(hits.stop) < STOP_LEVELS and (gone - downs[len(hits.stop)]) * side <= 0:
            hits.stop[len(hits.stop) + 1] = (when, day.quote(index, side))
        while len(hits.take) < len(ups) and ((price - (target := ups[len(hits.take)])) * side > 0 or own[index] and (own[index] - target) * side >= 0):
            hits.take[len(hits.take) + 1] = (when, target)
        if (price - best) * side > 0:
            best = price
        while ahead < len(ups) and (price - ups[ahead]) * side >= 0:
            ahead += 1
        if best in day.rank and price in day.rank:
            for ticks in range(fallen + 1, min(ahead, abs(day.rank[best] - day.rank[price])) + 1):
                hits.trail[ticks] = (when, day.quote(index, side))
                fallen = ticks
        if ahead > returned and (price - entry) * side <= 0:
            for ticks in range(returned + 1, ahead + 1):
                hits.back[ticks] = (when, day.quote(index, side))
            returned = ahead
    return hits


def _by_bar(core: AccountingCore, trade: Trade) -> Hits:
    found = lambda choices, hit_of: {ticks: hit for ticks in choices if (hit := hit_of(ticks))}
    over = lambda hit: hit if hit and hit[0] < trade.exit else None
    ahead = lambda ticks: ahead_price(core, trade, ticks)
    return Hits(found(range(1, STOP_LEVELS + 1), lambda ticks: _stop_bar(trade, stop_price(core, trade, ticks + SPREAD_TICKS))),
                found(STOP_CHOICES, lambda ticks: over(_take_bar(trade, ahead(ticks), ahead(ticks + 1)))),
                found(STOP_CHOICES, lambda ticks: over(_given_back(trade, ahead(ticks), lambda best: moved_price(core, trade.code, best, -trade.side, ticks)))),
                found(STOP_CHOICES, lambda ticks: over(_given_back(trade, ahead(ticks), lambda _best: trade.entry_price))))


def _stop_bar(trade: Trade, line: float) -> Hit | None:
    """The minute the holding first touched `line`, and the price: the line, or the minute's open when it opened beyond it."""
    for minute, open_, high, low, _close in trade.held:
        if trade.short and high >= line:
            return minute, max(line, open_)
        if not trade.short and low <= line:
            return minute, min(line, open_)
    return None


def _take_bar(trade: Trade, target: float, past: float) -> Hit | None:
    """The minute it traded at `past`, the next price after `target`."""
    for minute, open_, high, low, _close in trade.held:
        if (open_ - past) * trade.side >= 0:
            return minute, open_
        if ((low if trade.short else high) - past) * trade.side >= 0:
            return minute, target
    return None


def _given_back(trade: Trade, target: float, line_of: Callable[[float], float]) -> Hit | None:
    """The minute the holding, once it had stood at `target`, fell back to `line_of(the best price so far)`."""
    further = (lambda one, other: min(one, other)) if trade.short else (lambda one, other: max(one, other))
    reached = lambda price: (price - target) * trade.side >= 0
    beyond = lambda price, line: (price - line) * trade.side <= 0
    best = trade.entry_price
    if not reached(max((value for bar in trade.held for value in bar[2:4]), key=lambda value: value * trade.side, default=best)):
        return None
    for minute, open_, high, low, close in trade.held:
        far, near = (low, high) if trade.short else (high, low)
        best = further(best, open_)
        line = line_of(best)
        if reached(best) and beyond(near, line):
            return minute, open_ if beyond(open_, line) else line
        best = further(best, far)
        line = line_of(best)
        if reached(best) and beyond(close, line):
            return minute, line
    return None


def held_past(core: AccountingCore, trade: Trade, ticks: int, slip: int) -> bool:
    """Whether a pair stayed on past a stop of `ticks`: still held REACTION_MINUTES after it. Up to `slip` 升降單位 beyond what
    the stop gets is the stop being filled; only what stood further than that was held on -- also when it came back later."""
    past = hits_of(core, trade).stop.get(ticks + slip + 1 if slip else ticks)
    return past is not None and trade.over - past[0] > REACTION_MINUTES


# ---- the pair at a time, whatever it had reached

def prices_held(trade: Trade) -> list[Hit]:
    """What it traded at while the pair was held, each with when."""
    if trade.span:
        first, last = trade.span
        return list(zip(trade.ticks.at[first:last], trade.ticks.last[first:last]))
    return [(bar[0], bar[4]) for bar in trade.held if bar[0] < trade.exit]


def range_held(trade: Trade) -> list[float]:
    """Every price the pair could have been left at while it was held: what it traded at, its exit among them. Only the exit
    when nothing between the two fills is known."""
    if trade.span:
        first, last = trade.span
        return [trade.exit_price, *trade.ticks.last[first:last + 1]]
    return [trade.exit_price, *(value for bar in trade.held for value in bar[2:4])]


class After(NamedTuple):
    """What a stock traded at after a moment, to the close, in its order."""
    when: list[float]
    high: list[float]
    low: list[float]

    def until(self, minute: float | None) -> int:
        """How many of them are up to `minute` (None: all)."""
        return len(self.when) if minute is None else bisect_right(self.when, minute)

    def furthest(self, side: int, start: int, end: int) -> tuple[float, float]:
        """The worst and the best of them for a holding of `side`."""
        low, high = min(self.low[start:end]), max(self.high[start:end])
        return (low, high) if side > 0 else (high, low)


def range_after(trade: Trade, minute: float) -> After:
    if trade.span:
        start = trade.ticks.index(minute) + 1
        prices = trade.ticks.last[start:]
        return After(trade.ticks.at[start:], prices, prices)
    bars = [bar for bar in trade.bars if bar[0] > minute]
    return After([bar[0] for bar in bars], [bar[2] for bar in bars], [bar[3] for bar in bars])


def seen_before(trade: Trade, minute: float | None = None) -> list[Hit]:
    """What the stock had traded at before the pair was entered (or before `minute`), each with when."""
    if trade.span:
        end = trade.span[0] if minute is None else trade.ticks.index(minute)
        return list(zip(trade.ticks.at[:end], trade.ticks.last[:end]))
    until = trade.entry if minute is None else minute
    return [hit for bar in trade.bars if bar[0] < until for hit in ((bar[0], bar[1]), (bar[0], bar[2]), (bar[0], bar[3]), (bar[0], bar[4]))]


def moved_by(trade: Trade, minutes: int | None = None, minute: float | None = None) -> float | None:
    """How far the stock had gone before the entry (or before `minute`): from the day's open, or over the last `minutes`."""
    if trade.span:
        day, end = trade.ticks, trade.span[0] if minute is None else trade.ticks.index(minute)
        if end <= 0 or not day.last[0]:
            return None
        since = bisect_left(day.at, (trade.start if minute is None else minute) - (minutes or 0), 0, end) - 1
        return day.last[end - 1] / day.last[0 if minutes is None else max(since, 0)] - 1
    seen = seen_before(trade, minute)
    if not seen or not seen[0][1]:
        return None
    since = (trade.start if minute is None else minute) - (minutes or 0)
    start = seen[0][1] if minutes is None else next((price for when, price in reversed(seen) if when < since), seen[0][1])
    return seen[-1][1] / start - 1


def traded_at(trade: Trade, minute: float) -> float:
    """What it last traded at by `minute`, from the entry on."""
    if trade.span:
        return trade.ticks.last[max(trade.ticks.index(minute), trade.span[0])]
    return next((bar[4] for bar in reversed(trade.bars) if trade.entry <= bar[0] <= minute), trade.entry_price)


def left_at(trade: Trade, minute: float, side: int = 0) -> float:
    """What the pair gets when it is left at `minute`; what a holding of `side` in the same stock gets."""
    if trade.span:
        return trade.ticks.quote(max(trade.ticks.index(minute), trade.span[0]), side or trade.side)
    return next(bar[4] for bar in reversed(trade.bars) if bar[0] <= minute)


def left_later(trade: Trade, minutes: int | None) -> Hit | None:
    """The pair left `minutes` after its real exit, or at the close: when, and what it gets. None when the day had nothing after."""
    end = trade.ticks.at[-1] if trade.span else trade.bars[-1][0]
    until = end if minutes is None else min(end, trade.over + minutes)
    moved = trade.ticks.index(until) > trade.span[1] if trade.span else any(trade.exit < bar[0] <= until for bar in trade.bars)
    return (until, left_at(trade, until)) if moved else None


# ---- the other side, taken where the pair was stopped

def turned_after(core: AccountingCore, trade: Trade, ticks: int, hit: Hit, end: str, slip: int = 0) -> list[Hit]:
    """Each holding after the stop filled at `hit`, the first on the other side of the pair: when it was over, what it made.
    Empty when nothing was left of the pair's day (or, for `exit`, of its holding) to turn in."""
    minute, price = hit
    close, over = (trade.ticks.last[-1], trade.ticks.at[-1]) if trade.span else (trade.bars[-1][4], trade.bars[-1][0])
    last = trade.over if end == "exit" else over
    if last <= minute:
        return []
    side, made, kind = -trade.side, [], core.instrument_kind(trade.code)
    got = lambda value: moved(value, -side, slip, kind)

    def made_at(value: float) -> float:
        whole = (side, price, got(value))
        if whole not in trade.rounds:
            trade.rounds[whole] = round_net(core, trade.code, trade.qty, *whole)
        return trade.rounds[whole]

    if end in ("exit", "close"):
        return [(last, made_at(trade.exit_price if end == "exit" else close))]
    for at, out in _stops_after(trade, ticks, kind, minute, lambda: (side, price)):
        made.append((at, made_at(out)))
        if end == "stop" or at >= last:
            return made
        side, price = -side, got(out)
    return [*made, (last, made_at(close))]


def _stops_after(trade: Trade, ticks: int, kind: str, minute: float, holding: Callable[[], tuple[int, float]]):
    """Each time the holding of then (`holding()`: its side and its entry, asked again after every one) is stopped: when, and
    the price got. One bar, or one print, stops once."""
    side, price = holding()
    if trade.span:
        day = trade.ticks
        index = day.index(minute)
        while (index := day.stopped(index + 1, side, moved(price, -side, ticks, kind))) is not None:
            yield day.at[index], day.quote(index, side)
            side, price = holding()
        return
    line = moved(price, -side, ticks + SPREAD_TICKS, kind)
    for at, open_, high, low, close in trade.bars:
        if at < minute:
            continue
        if at == minute:
            open_, high, low = price, max(price, close), min(price, close)
        if (low <= line) if side > 0 else (high >= line):
            yield at, min(line, open_) if side > 0 else max(line, open_)
            side, price = holding()
            line = moved(price, -side, ticks + SPREAD_TICKS, kind)
