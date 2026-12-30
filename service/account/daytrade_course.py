"""A 當沖 pair minute by minute from its entry: what leaving would have made, whether it was ahead, losing or still between
the two, which way it set off and when, and whether it came to a profit again.

Ahead is over 0 after fees and tax. Losing is worse than the bid-ask spread the entry paid: an order that takes the ask
stands one price lower at once without anything having moved. Between them a pair has no direction yet. A side counts once
the pair has stood on it for STAND minutes (a dip shorter than that is part of it), or when it was closed on it: a price
that is touched for a second is a print going back and forth, not a turn."""
from __future__ import annotations

from bisect import bisect_right
from dataclasses import asdict, dataclass
from math import ceil
from typing import Any, Iterable, NamedTuple

from service.account.accounting_core import AccountingCore
from service.account.daytrade_path import left_at, prices_held
from service.account.daytrade_stops import SPREAD_TICKS, Trade, net_at, stop_price

STAND = 1.0
# How many minutes in a row under water are looked at.
LONGEST = 180

AHEAD, BETWEEN, LOSING = "w", "f", "l"
# How a pair set off: to a profit, or wrong -- after a profit too short to count, after a price better than its entry that
# did not cover what trading costs, or at once.
FIRST = (("up", "先往賺"), ("brief", "短暫賺過才走錯"), ("bit", "先對一點才走錯"), ("straight", "直接走錯"))
# The whole way: right is ahead; wrong, once it had been right, is any time without a profit.
KINDS = (("right", "一路對"), ("right_wrong_right", "對→錯→對"), ("right_wrong", "對→錯"), ("wrong_right", "錯→對"), ("wrong_right_wrong", "錯→對→錯"), ("wrong", "一路錯"))

Point = tuple[float, int]   # minutes since the entry, what leaving at the last price would make


class Run(NamedTuple):
    start: float
    end: float
    on: float   # minutes of it really on that side


def side_of(value: float, line: float) -> str:
    return AHEAD if value > 0 else LOSING if value < line else BETWEEN


def stretches(points: Iterable[Point], end: float, line: float, side: str) -> list[Run]:
    """The stretches on one side, those less than STAND apart being one."""
    out: list[Run] = []
    since = None

    def add(start: float, stop: float) -> None:
        if out and start - out[-1].end < STAND:
            out[-1] = Run(out[-1].start, stop, out[-1].on + stop - start)
        else:
            out.append(Run(start, stop, stop - start))

    for minute, value in points:
        if side_of(value, line) == side:
            since = minute if since is None else since
        elif since is not None:
            add(since, minute)
            since = None
    if since is not None:
        add(since, end)
    return out


def counts(run: Run) -> bool:
    return run.end - run.start >= STAND and run.on >= (run.end - run.start) / 2


def stood_ahead(points: list[Point], end: float) -> float | None:
    """When it was first known that the pair had come to a profit: STAND minutes into the first stretch that counts."""
    return next((run.start + STAND for run in stretches(points, end, 0, AHEAD) if counts(run)), None)


@dataclass
class Course:
    """One pair. Times are minutes since the entry; None where it never was."""
    line: int               # what leaving makes where losing begins
    end: float
    at: list[int]           # what leaving makes at each whole minute it was held, at the last price; the first is the entry
    peaks: list[int]        # the most it made within the minute before each of them, 0 when it was not ahead
    opened: int             # the first whole minute of the day it was held at
    clock: list[int]        # what leaving makes at each whole minute of the day from there on
    states: str             # AHEAD, BETWEEN or LOSING at each of them
    out: list[float]        # the price got when left at each whole minute from the first on, to the close
    first: str
    first_at: float | None
    kind: str
    ups: int                # how many times it came to a profit: its stretches ahead that count
    lost_at: float | None   # when it was first losing
    back: float | None      # when it was ahead again after that
    wrong_at: float | None  # when a pair that set off right first stopped being ahead
    stay: float | None      # a loser's minutes ahead, all together
    fell: float | None      # when a loser was ahead for the last time
    settled: float          # from when it stayed as it ended: a winner never losing again, a loser never ahead again
    touched: bool           # whether it was ahead at all, however short
    last_up: float | None   # the last time of the day the stock put it ahead, held or not
    losing: str             # for each whole number of minutes it was losing without being ahead: "1" when the stock put it ahead again by the close
    worst: int
    best: int

    @property
    def right(self) -> bool:
        return self.first == "up"

    @property
    def ahead_at(self) -> float | None:
        """When it first came to a profit."""
        return self.first_at if self.right else self.back

    @property
    def took(self) -> float | None:
        return None if self.back is None else self.back - self.lost_at

    def net(self, minute: int, profit: float) -> int:
        """What it stood at `minute` whole minutes in, its result once it was over."""
        return self.at[minute] if minute < len(self.at) else round(profit)

    def by_clock(self, minute: int, profit: float) -> int:
        """What it stood at at a minute of the day: 0 before it was entered, its result once it was over."""
        return 0 if minute < self.opened else self.clock[minute - self.opened] if minute - self.opened < len(self.clock) else round(profit)

    def state(self, minute: int, profit: float) -> str:
        """The same as a side; once it was over, whether it had won."""
        return self.states[minute] if minute < len(self.states) else AHEAD if profit > 0 else LOSING

    def wire(self) -> dict[str, Any]:
        return asdict(self)


def _settled(points: list[Point], end: float, line: int) -> float:
    if points[-1][1] > 0:
        return max((after for (_, value), (after, _) in zip(points, points[1:]) if value < line), default=0)
    last = max((minute for minute, value in points if value > 0), default=-1)
    return next((minute for minute, value in points if minute > last and value < line), end)


def _marks(held: list[Point], line: int, last_up: float | None) -> str:
    marks, since = "", None
    for (minute, value), (after, _) in zip(held, held[1:]):
        if value > 0:
            since = None
        elif since is None and value < line:
            since = minute
        while since is not None and len(marks) < LONGEST and after - since > len(marks) + 1:
            marks += "1" if last_up is not None and last_up > since + len(marks) + 1 else "0"
    return marks


def course_of(core: AccountingCore, trade: Trade) -> Course:
    """`trade` must be covered."""
    made: dict[float, int] = {}

    def net(price: float) -> int:
        if price not in made:
            made[price] = round(net_at(core, trade, price))
        return made[price]

    profit, end, kept = round(trade.profit), trade.over - trade.start, trade.kept_on()
    points: list[Point] = [(max(0.0, minute - trade.start), net(price)) for minute, price in prices_held(trade)] + [(end, profit)]
    whole: list[Point] = [(minute - trade.start, net(price)) for minute, price in prices_held(kept)] + [(kept.over - trade.start, net(kept.exit_price))]
    # Where losing begins: a price worse than the one next to the entry, or than the best bid (a short: the best ask) of then.
    spread = stop_price(core, trade, SPREAD_TICKS)
    if trade.span:
        quote = trade.ticks.quote(trade.span[0], trade.side)
        spread = min(spread, quote) if trade.side > 0 else max(spread, quote)
    line, flat, whens = net(spread), net(trade.entry_price), [minute for minute, _value in points]
    stood = lambda minute: points[max(0, bisect_right(whens, minute) - 1)][1]
    at, opened = [stood(minute) for minute in range(int(end) + 1)], ceil(trade.start)
    peaks = [0] * (int(end) + 2)
    for minute, value in points:
        peaks[ceil(minute)] = max(peaks[ceil(minute)], value)
    close = (trade.ticks.at[-1] if trade.span else trade.bars[-1][0]) - trade.start
    out = [left_at(trade, trade.start + minute) for minute in range(1, int(close) + 1)] + [trade.ticks.last[-1] if trade.span else trade.bars[-1][4]]

    won, last_up = profit > 0, next((minute for minute, value in reversed(whole) if value > 0), None)
    last_side, above = side_of(profit, line), stretches(points, end, line, AHEAD)
    real = lambda runs, side: [run for index, run in enumerate(runs) if counts(run) or (side == last_side and index == len(runs) - 1 and run.end >= end)]
    ups, downs = real(above, AHEAD), real(stretches(points, end, line, LOSING), LOSING)
    first_at, up = min(((runs[0].start, side) for side, runs in ((True, ups), (False, downs)) if runs), default=(None, won), key=lambda item: item[0])
    lost_at = downs[0].start if downs else None
    back = next((run.start for run in ups if downs and run.start > lost_at), None)
    if up:
        first, kind = "up", ("right" if ups and ups[0].end >= end else "right_wrong_right") if won else "right_wrong"
    else:
        best = max((value for minute, value in points if first_at is not None and minute < first_at), default=flat)
        first, kind = "brief" if best > 0 else "bit" if best > flat else "straight", "wrong_right" if won else "wrong_right_wrong" if ups else "wrong"
    return Course(
        line=line, end=end, at=at, peaks=peaks, opened=opened, clock=[stood(minute - trade.start) for minute in range(opened, ceil(trade.start + end))], states="".join(side_of(value, line) for value in at), out=out,
        first=first, first_at=first_at, kind=kind, ups=len(ups), lost_at=lost_at, back=back, wrong_at=ups[0].end if up and kind != "right" and ups else None,
        stay=sum(run.end - run.start for run in ups) if ups and not won else None, fell=ups[-1].end if ups and not won else None,
        settled=_settled(points, end, line), touched=bool(above), last_up=last_up, losing=_marks(points, line, last_up), worst=min(value for _minute, value in points), best=max(value for _minute, value in points))
