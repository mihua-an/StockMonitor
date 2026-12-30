"""A traded day of one stock print by print: what it last traded at and the best bid and ask, each time one of them moved.

A day comes from Market Runtime's own record (prints and the order book) or from the broker's history (prints, each at the
bid or at the ask). A print says where the side it traded at stood; without the book the other side is taken to be one
升降單位 away, as it is nearly always."""
from __future__ import annotations

from array import array
from bisect import bisect_left, bisect_right
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Iterable, Iterator, Sequence

from service.market.semantics.twse_price_policy import twse_tick_size
from service.market.shared.session_identity_contract import closing_publication, session_minute_span

# One row of a day: [seconds of the day, price, volume, side] of a print -- side 1 at the ask, -1 at the bid, 0 not told --
# and, where the book is held, the best bid and ask after it; price 0 for a row that only moved the book.
Row = list[float]
_FIRST, _LAST = session_minute_span("shioaji", "STK", "DAY")
# The seconds a day's prints are taken from: its open until no closing match can come any more (a delayed one is at 13:33).
# The broker's history does not mark the 盤後定價 print of 14:30, so the end is held here, not only by that mark.
SESSION = (_FIRST * 60, ((closing_publication("shioaji", "STK", "DAY") or _LAST) + 1) * 60)
PRICE_SCALE = 10_000
BLOCK = 64
NEAR_SECONDS = 3   # how far from a fill's second its print is looked for


def _beside(price: float, up: bool, kind: str) -> float:
    """The price one 升降單位 above or below."""
    value = Decimal(str(price))
    tick = twse_tick_size(value if up else value - Decimal("0.0001"), kind)
    return price if tick is None else float(value + tick if up else value - tick)


@dataclass
class DayTicks:
    at: Sequence[float] = field(default_factory=list)  # minutes of the day
    last: list[float] = field(default_factory=list)
    bid: list[float] = field(default_factory=list)
    ask: list[float] = field(default_factory=list)
    rank: dict[float, int] = field(default_factory=dict)   # a price's place, counted in 升降單位
    floors: list[float] = field(default_factory=list)      # of every BLOCK states the lowest ask and the highest bid:
    ceilings: list[float] = field(default_factory=list)    # a stop is looked for by stepping over the ones it is not in

    @classmethod
    def of(cls, rows: Iterable[Row], kind: str) -> "DayTicks | None":
        """The day in `rows`, which are in time order; None when nothing traded in it."""
        day, last, bid, ask, (opens, ends) = cls(), 0.0, 0.0, 0.0, SESSION
        near: dict[tuple[float, bool], float] = {}

        def beside(price: float, up: bool) -> float:
            if (price, up) not in near:
                near[(price, up)] = _beside(price, up, kind)
            return near[(price, up)]

        for second, price, _volume, side, *book in rows:
            if not opens <= second < ends:
                continue
            last = price or last
            if book:
                bid, ask = book
            elif side > 0 or not bid:
                bid, ask = beside(price, False), price
            elif side < 0:
                bid, ask = price, beside(price, True)
            if last and (not day.at or (last, bid, ask) != (day.last[-1], day.bid[-1], day.ask[-1])):
                for column, value in ((day.at, round(second, 3) / 60), (day.last, last), (day.bid, bid), (day.ask, ask)):
                    column.append(value)
        return cls.standing(array("d", day.at), day.last, day.bid, day.ask, kind) if day.at else None

    @classmethod
    def standing(cls, at: Sequence[float], last: list[float], bid: list[float], ask: list[float], kind: str) -> "DayTicks":
        """The day whose states are these."""
        day = cls(at, last, bid, ask)
        price, place, top = min(day.last), 0, max(day.last)
        while price <= top:
            day.rank[price] = place
            above = _beside(price, True, kind)
            if above <= price:
                break
            price, place = above, place + 1
        for start in range(0, len(day.at), BLOCK):
            asks = [ask for ask in day.ask[start:start + BLOCK] if ask]
            day.floors.append(min(asks) if asks else float("inf"))
            day.ceilings.append(max(day.bid[start:start + BLOCK]))
        return day

    def index(self, minute: float) -> int:
        """The state in force at `minute`; -1 before the first."""
        return bisect_right(self.at, minute) - 1

    def quote(self, index: int, side: int) -> float:
        """What closing a holding of `side` gets at `index`: the best bid for a long, the best ask for a short. The day ends
        in an auction: everything left is closed at its price."""
        price = self.bid[index] if side > 0 else self.ask[index]
        return self.last[index] if not price or index == len(self.at) - 1 else price

    def stopped(self, start: int, side: int, line: float) -> int | None:
        """The first state from `start` on in which `line` is the best ask (of a short: the best bid) or is past."""
        index, end = start, len(self.at)
        while index < end:
            block = index // BLOCK
            if (self.floors[block] <= line) if side > 0 else (self.ceilings[block] >= line):
                for at in range(index, min(end, (block + 1) * BLOCK)):
                    gone = self.ask[at] if side > 0 else self.bid[at]
                    if gone and (gone - line) * side <= 0:
                        return at
            index = (block + 1) * BLOCK
        return None

    def _minute(self, minute: int) -> range:
        return range(bisect_left(self.at, minute), bisect_left(self.at, minute + 1))

    def _filled(self, at: float, price: float) -> tuple[list[int], int]:
        """Of a fill at `price` in the second that starts at `at`: the states of that second at its price, and the state
        nearest to it otherwise -- what stood then when that was its price, else the closest print at it within
        NEAR_SECONDS (the broker's clock and the exchange's are not the same one), else what stood then."""
        near = range(bisect_left(self.at, at - NEAR_SECONDS / 60), bisect_left(self.at, at + (NEAR_SECONDS + 1) / 60))
        same = [index for index in near if self.last[index] == price]
        held, standing = [index for index in same if at - 1e-6 <= self.at[index] < at + 1 / 60 - 1e-6], self.index(at + 1 / 60 - 1e-6)
        if standing >= 0 and self.last[standing] == price or not same:
            return held, standing
        return held, min(same, key=lambda index: abs(self.at[index] - at))

    def entered(self, minute: int, price: float, second: int | None = None) -> int:
        """Where a fill at `price` is taken to have been. With its second, the first print at its price in it. With only
        its minute: the first time it traded there, else (an average of several fills) the end of the minute."""
        if second is not None:
            held, nearest = self._filled(minute + second / 60, price)
            return held[0] if held else nearest
        inside = self._minute(minute)
        return next((index for index in inside if self.last[index] == price), self.index(minute + 1 - 1e-6))

    def left(self, minute: int, price: float, second: int | None = None) -> int:
        """The same of an exit: the last time it traded there, else the start of the minute."""
        if second is not None:
            held, nearest = self._filled(minute + second / 60, price)
            return max(held[-1] if held else nearest, 0)
        inside = self._minute(minute)
        return next((index for index in reversed(inside) if self.last[index] == price), max(self.index(minute), 0))


def rows_of_events(events: Iterable[dict[str, Any]]) -> Iterator[Row]:
    """The day's rows, in time order, from Market Runtime's record of it (service/market/history/rust_historical_store_reader.py),
    which is in arrival order: prints filled in after an outage come behind the ones that followed it. Trial matching is no
    trade, and the book of an auction names no price to trade at. A print filled in has no book of its own time: its row
    is one without, like the broker's history, and the next book is told whether or not it is the one before."""
    bid = ask = 0.0
    filled_in = False
    for event in sorted(events, key=lambda event: event["exchange_ts_ns"]):
        payload = event.get("payload") or {}
        kind, second = payload.get("kind"), (event["exchange_ts_ns"] / 1e9 + 8 * 3600) % 86400
        if payload.get("simtrade") or payload.get("after_hours"):
            continue
        if kind == "trade":
            backfill = bool((event.get("flags") or {}).get("backfill"))
            filled_in = filled_in or backfill
            yield [round(second, 3), payload["price"] / PRICE_SCALE, payload["volume"], payload.get("side") or 0, *([] if backfill else [bid, ask])]
        elif kind == "order_book":
            bids, asks = payload.get("bids") or [], payload.get("asks") or []
            best = (bids[0]["price"] / PRICE_SCALE if bids else 0.0, asks[0]["price"] / PRICE_SCALE if asks else 0.0)
            if (filled_in or best != (bid, ask)) and not (best[0] and best[1] and best[0] >= best[1]):
                (bid, ask), filled_in = best, False
                yield [round(second, 3), 0, 0, 0, bid, ask]
