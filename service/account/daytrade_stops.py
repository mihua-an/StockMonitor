"""A 當沖 pair on its day, what it would have made closed at another price, and what a fixed stop would have made of the
pairs: out at the stop, or out and turned to the other side there (反手).

The ledger keeps an entry and an exit to the second, or only to the minute where no more was entered. On a day held print
by print (daytrade_ticks.py) the fill is the print at its price in that second, or in that minute; on 1-minute bars what happened inside those two minutes is not known to be before or after it, so the path of
a holding is the close of its entry minute, every whole minute between, and the open of its exit minute.
"""
from __future__ import annotations

from collections import defaultdict
from copy import copy
from dataclasses import dataclass
from decimal import Decimal
from functools import lru_cache
from itertools import accumulate
from typing import Any, Callable, Iterable

from service.account.accounting_core import AccountingCore
from service.account.daytrade_ticks import DayTicks
from service.account.trade_metrics import clock_minute, clock_second
from service.market.semantics.twse_price_policy import twse_tick_size

# One bar: (minute of the day, open, high, low, close).
Bar = tuple[int, float, float, float, float]

STOP_CHOICES = tuple(range(1, 31))
DEFAULT_STOP = 5
# 滑價: how many 升降單位 worse than the price it was sent at an order is taken to be filled.
SLIPS = (0, 1, 2, 3)
# How a turned holding ends: when the pair was really closed, at the day's close, at a stop of its own (else the close),
# or turned again at every stop until the close.
REVERSE_ENDS = ("exit", "close", "stop", "flip")
# Buying takes the ask, so the bid is one 升降單位 under the entry from the start (a short: the ask above it). A pair that
# never stood further against its entry than that was never losing more than what trading costs.
SPREAD_TICKS = 1
# A pair out within this many minutes of when a rule says kept to it: what was left was a fast market, not a rule left undone.
REACTION_MINUTES = 3
# How many of the best results are left out to see whether the rest carries the total.
BEST = 5


@dataclass
class Trade:
    """One 當沖 pair with the path of its day."""
    row: dict[str, Any]
    bars: list[Bar]
    ticks: DayTicks | None = None   # its day print by print, where that is held

    def __post_init__(self) -> None:
        row = self.row
        self.id: int = row["id"]
        self.date: str = row["realized_date"]
        self.code: str = row["code"]
        self.short: bool = row["direction"] == "空"
        self.side: int = -1 if self.short else 1
        buy, sell = clock_minute(row["buy_time"]), clock_minute(row["sell_time"])
        self.entry, self.exit = (sell, buy) if self.short else (buy, sell)
        # The seconds of those two minutes, None where the ledger has only the minute.
        bought, sold = clock_second(row["buy_time"]), clock_second(row["sell_time"])
        self.seconds: tuple[int | None, int | None] = (sold, bought) if self.short else (bought, sold)
        self.entry_price, self.exit_price = ((float(row["sell_price"]), float(row["buy_price"])) if self.short
                                             else (float(row["buy_price"]), float(row["sell_price"])))
        self.qty = float(row["qty"])
        self.profit = float(row["profit"])
        self.timed = self.entry is not None and self.exit is not None and self.opened <= self.closed
        self.covered = self.timed and bool(self.bars)
        self._place()

    @property
    def opened(self) -> float:
        """The entry in minutes of the day, to the second when both ends have one: only then can they be compared so."""
        return self.entry + (0 if None in self.seconds else self.seconds[0] / 60)

    @property
    def closed(self) -> float:
        return self.exit + (0 if None in self.seconds else self.seconds[1] / 60)

    def _place(self) -> None:
        """Where on its day the pair stood: `held` its bars, `span` its first and last print, `start` and `over` in minutes."""
        self.hits: Any = None   # daytrade_path.hits_of, once it is asked for
        self.rounds: dict[tuple[int, float, float], float] = {}   # daytrade_path.turned_after's: a side turned again and again meets the same prices
        self.held = self._held() if self.covered else []
        self.start, self.over = self.entry, self.exit
        self.span: tuple[int, int] | None = None
        if self.covered and self.ticks:
            first, last = self.ticks.entered(self.entry, self.entry_price, self.seconds[0]), self.ticks.left(self.exit, self.exit_price, self.seconds[1])
            if 0 <= first < last:
                # A state that stood before the fill's second began is the price it was filled at, not when.
                at = lambda index, minute, second: max(self.ticks.at[index], minute + (second or 0) / 60)
                self.span, self.start, self.over = (first, last), at(first, self.entry, self.seconds[0]), at(last, self.exit, self.seconds[1])

    def kept_on(self) -> "Trade":
        """The same pair held to the close."""
        later = copy(self)
        later.exit, later.exit_price, later.seconds = self.bars[-1][0], self.bars[-1][4], (self.seconds[0], None)
        later._place()
        if self.span:
            later.span, later.start, later.over = (self.span[0], len(self.ticks.at) - 1), self.start, self.ticks.at[-1]
        return later

    def _held(self) -> list[Bar]:
        path: list[Bar] = []
        for bar in self.bars:
            minute, open_, _high, _low, close = bar
            if minute == self.entry and self.entry < self.exit:
                path.append((minute, close, close, close, close))
            elif self.entry < minute < self.exit:
                path.append(bar)
            elif minute == self.exit and self.entry < self.exit:
                path.append((minute, open_, open_, open_, open_))
        return path


@dataclass
class Round:
    """One decision: the overlapping pairs of a stock on one side."""
    trades: list[Trade]

    @property
    def profit(self) -> float: return sum(trade.profit for trade in self.trades)
    @property
    def entry(self) -> int: return min(trade.entry for trade in self.trades)
    @property
    def exit(self) -> int: return max(trade.exit for trade in self.trades)
    @property
    def opened(self) -> float: return min(trade.opened for trade in self.trades)
    @property
    def closed(self) -> float: return max(trade.closed for trade in self.trades)
    @property
    def ids(self) -> list[int]: return [trade.id for trade in self.trades]
    @property
    def lots(self) -> float: return sum(trade.qty for trade in self.trades) / 1000

    def wire(self) -> dict[str, Any]:
        first = self.trades[0]
        return {"code": first.code, "name": first.row["name"], "direction": first.row["direction"], "profit": round(self.profit),
                "entry": self.entry, "exit": self.exit, "lots": self.lots, "pair_ids": self.ids}


def rounds_by_day(trades: Iterable[Trade]) -> dict[str, list[Round]]:
    """Each day's rounds in the order they were entered."""
    days: dict[str, list[Round]] = defaultdict(list)
    last: dict[tuple[str, str, bool], Round] = {}
    for trade in sorted((trade for trade in trades if trade.timed), key=lambda trade: (trade.date, trade.opened, trade.closed, trade.id)):
        key = (trade.date, trade.code, trade.short)
        held = last.get(key)
        # The same minute in and out is still its own holding: only an overlap joins.
        if held is not None and (trade.opened < held.closed or trade.opened == held.opened):
            held.trades.append(trade)
            continue
        last[key] = Round([trade])
        days[trade.date].append(last[key])
    return dict(days)


def net_at(core: AccountingCore, trade: Trade, exit_price: float) -> float:
    """The pair's profit had it been closed at `exit_price`, charged as the ledger charges it."""
    row, dec = trade.row, lambda value: Decimal(str(value))
    gross = core.floor_decimal(dec(row["qty"]) * dec(round(exit_price, 4)))
    fee = core.fee_for_order("台股", gross)
    if trade.short:
        return float(dec(row["sell_amount"]) - dec(row["sell_fee"]) - dec(row["tax"]) - gross - fee)
    tax = core.floor_decimal(gross * core.sell_tax_rate("台股", trade.code, "當沖"))
    return float(gross - fee - tax - dec(row["buy_amount"]) - dec(row["buy_fee"]))


@lru_cache(maxsize=65536)
def _steps(price: float, against: int, count: int, kind: str) -> float:
    """`price` moved `count` 升降單位 in the direction `against` (+1 up, -1 down)."""
    value = Decimal(str(price))
    for _ in range(count):
        # Going down from a boundary (50.0) the tick is the lower table's.
        probe = value - Decimal("0.0001") if against < 0 else value
        tick = twse_tick_size(probe, kind)
        if tick is None:
            break
        value += tick * against
    return float(value)


def moved(price: float, direction: int, ticks: int, kind: str) -> float:
    """`price` moved `ticks` 升降單位 of an instrument of `kind` up (+1) or down (-1)."""
    return _steps(price, direction, ticks, kind) if ticks else price


def moved_price(core: AccountingCore, code: str, price: float, direction: int, ticks: int) -> float:
    return moved(price, direction, ticks, core.instrument_kind(code))


def filled(core: AccountingCore, code: str, side: int, price: float, slip: int) -> float:
    """What closing a holding of `side` (+1 long, -1 short) at `price` gets: `slip` 升降單位 worse. Opening one is closing the
    other side."""
    return moved_price(core, code, price, -side, slip)


def stop_price(core: AccountingCore, trade: Trade, ticks: int) -> float:
    return _steps(trade.entry_price, -trade.side, ticks, core.instrument_kind(trade.code))


def ahead_price(core: AccountingCore, trade: Trade, ticks: int) -> float:
    return _steps(trade.entry_price, trade.side, ticks, core.instrument_kind(trade.code))


def round_net(core: AccountingCore, code: str, qty: float, side: int, opened: float, closed: float) -> float:
    """A whole 當沖 of `qty` shares from `opened` to `closed`, charged as the ledger charges it."""
    bought, sold = (opened, closed) if side > 0 else (closed, opened)
    buy, sell = (core.floor_decimal(Decimal(str(qty)) * Decimal(str(round(value, 4)))) for value in (bought, sold))
    tax = core.floor_decimal(sell * core.sell_tax_rate("台股", code, "當沖"))
    return float(sell - core.fee_for_order("台股", sell) - tax - buy - core.fee_for_order("台股", buy))


def cumulative(dates: list[str], results: Iterable[tuple[str, float]]) -> list[int]:
    """What `results` added up to at the end of each of `dates`."""
    by_day: dict[str, float] = defaultdict(float)
    for day, value in results:
        by_day[day] += value
    return [round(total) for total in accumulate(by_day[day] for day in dates)]


def _summary(dates: list[str], results: list[tuple[Trade, float]]) -> dict[str, Any]:
    """The pairs' whole result one way of leaving them, each half of the days beside it: a rule that helps in one half
    only was found, not learned."""
    middle = dates[len(dates) // 2] if dates else ""
    changed = lambda early: round(sum(value - trade.profit for trade, value in results if (trade.date < middle) == early))
    return {
        "profit": round(sum(value for _trade, value in results)), "change": round(sum(value - trade.profit for trade, value in results)),
        "win_rate": sum(value > 0 for _trade, value in results) / len(results) if results else None,
        "biggest_loss": round(min((value for _trade, value in results), default=0)),
        "first_half": changed(True), "second_half": changed(False), "curve": cumulative(dates, ((trade.date, value) for trade, value in results)),
    }


def _turned_summary(dates: list[str], results: list[tuple[Trade, float]], legs: list[tuple[Trade, list[float]]]) -> dict[str, Any]:
    made = [(trade, sum(leg)) for trade, leg in legs]
    of = lambda won: [value for trade, value in made if (trade.profit > 0) == won]
    return {**_summary(dates, results), "pairs": len(made), "count": sum(len(leg) for _trade, leg in legs),
            "wins": sum(value > 0 for _trade, value in made), "made": round(sum(value for _trade, value in made)),
            "without_best": round(sum(sorted(value for _trade, value in made)[:-BEST])),
            "by_actual": {key: {"count": len(of(won)), "made": round(sum(of(won)))} for key, won in (("loss", False), ("win", True))}}


def _kept(stopped: list[tuple[Trade, float]]) -> dict[str, Any]:
    actual, kept = sum(trade.profit for trade, _value in stopped), sum(value for _trade, value in stopped)
    return {"count": len(stopped), "actual": round(actual), "stopped": round(kept), "change": round(kept - actual), "pair_ids": [trade.id for trade, _value in stopped]}


def stop_results(trades: list[Trade], stopped_at: Callable[[Trade, int], float | None], turned_at: Callable[[Trade, int, str], list[tuple[int, float]]]) -> list[dict[str, Any]]:
    """What the covered pairs would have made with a stop of 1..30 升降單位, alone and turned at it in each of REVERSE_ENDS.
    `stopped_at`: what a pair made at a stop, None when it never reached it; `turned_at`: daytrade_path.turned_after of it there."""
    ordered = sorted(trades, key=lambda trade: (trade.date, trade.entry))
    dates = sorted({trade.date for trade in ordered})
    rows = []
    for ticks in STOP_CHOICES:
        alone: list[tuple[Trade, float]] = []
        turned: dict[str, list[tuple[Trade, float]]] = {end: [] for end in REVERSE_ENDS}
        legs: dict[str, list[tuple[Trade, list[float]]]] = {end: [] for end in REVERSE_ENDS}
        stopped: list[tuple[Trade, float]] = []
        for trade in ordered:
            left = stopped_at(trade, ticks)
            value = trade.profit if left is None else left
            alone.append((trade, value))
            made = {end: [value for _over, value in turned_at(trade, ticks, end)] for end in REVERSE_ENDS}
            for end in REVERSE_ENDS:
                turned[end].append((trade, value + sum(made[end])))
                if made[end]:
                    legs[end].append((trade, made[end]))
            if left is not None:
                stopped.append((trade, value))
        rows.append({
            "ticks": ticks, **_summary(dates, alone), "stopped": len(stopped),
            "saved": sum(value > trade.profit for trade, value in stopped), "hurt": sum(value < trade.profit for trade, value in stopped),
            "wins_lost": sum(trade.profit > 0 >= value for trade, value in stopped),
            "pair_ids": [trade.id for trade, _value in stopped],
            # What keeping to the stop costs in the pairs that came back to a profit, and saves in those that did not.
            "by_actual": {key: _kept([item for item in stopped if (item[0].profit > 0) == won]) for key, won in (("win", True), ("loss", False))},
            "reverse": {end: _turned_summary(dates, turned[end], legs[end]) for end in REVERSE_ENDS},
        })
    return rows
