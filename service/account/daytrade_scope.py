"""Which of the ledger's 當沖 pairs the page 當沖 counts: one choice, the same on every part of it."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Mapping

from service.account.daytrade_stops import Trade
from service.account.ledger_days import asked_days

SIDES = ("all", "long", "short")


def pair_key(row: Mapping[str, Any]) -> str:
    """What names a pair while the ledger is computed again: its two trades (page_markup.js pairKey)."""
    return f"{row['buy_trade_id']}|{row['sell_trade_id']}"


@dataclass(frozen=True)
class Scope:
    """What is counted: the days from `start` to `end` ("" for no end of its own), one side or both, leaving out the
    pairs named in `without` -- a few large ones can carry a whole result."""
    start: str = ""
    end: str = ""
    side: str = "all"
    without: frozenset[str] = frozenset()

    @classmethod
    def read(cls, asked: Mapping[str, str]) -> tuple["Scope", dict[str, str]]:
        """The scope a request names -- its days by `period` or `start` and `end` (ledger_days.asked_days); 當沖 is 台股
        only --, and the rest of the request."""
        rest = dict(asked)
        start, end = asked_days("台股", *(rest.pop(key, "") for key in ("period", "start", "end")))
        without = rest.pop("without", "")
        side = rest.pop("scope", "all")
        if side not in SIDES:
            raise ValueError(f"no such side: {side!r}")
        return cls(start, end, side, frozenset(without.split(",")) if without else frozenset()), rest

    # Each of these is told of a pair as the ledger holds it (Trade.row).
    def in_days(self, row: Mapping[str, Any]) -> bool:
        return (not self.start or self.start <= row["realized_date"]) and (not self.end or row["realized_date"] <= self.end)

    def on_side(self, row: Mapping[str, Any]) -> bool:
        return self.side == "all" or (row["direction"] == "空") == (self.side == "short")

    def left_out(self, row: Mapping[str, Any]) -> bool:
        return pair_key(row) in self.without

    def counts(self, row: Mapping[str, Any]) -> bool:
        return self.in_days(row) and self.on_side(row) and not self.left_out(row)

    def of(self, trades: Iterable[Trade]) -> list[Trade]:
        return [trade for trade in trades if self.counts(trade.row)]
