"""盤別: what the day looked like when each 當沖 pair was entered -- how far 大盤, the stock's industry and the stock itself
stood from their last close, and at what time -- and which of these the ledger enters most. Counted for the pairs asked for
and, with a choice made, for those like it."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from itertools import product
from statistics import median
from typing import Any, Callable, Iterable, Mapping

from service.account.daytrade_stops import Bar, Trade
from service.account.trade_metrics import ENTRY_TIME_BANDS, entry_band

# What is looked at: (key, label, the limits its bands are cut at). The middle band is 平盤.
MOVES: tuple[tuple[str, str, tuple[float, float, float]], ...] = (
    ("market", "大盤", (0.003, 0.01, 0.02)), ("industry", "產業", (0.005, 0.015, 0.03)), ("stock", "個股", (0.01, 0.03, 0.05)))
# When a move is read: at the entry, as the user saw it, or at the day's close.
WHEN = ("entry", "close")
FLAT = 3
STATES = {-1: "跌", 0: "平", 1: "漲"}
# Every kind of day the three can make: 漲, 平 or 跌 of each.
KINDS = ["".join(states) for states in product((STATES[1], STATES[0], STATES[-1]), repeat=len(MOVES))]


# How a day went: where it opened against the last close, and where it closed against its open. Known only once it is over.
SHAPE = "_shape"
OPENED, WENT = {1: "開高", 0: "開平", -1: "開低"}, {1: "走高", 0: "後平盤", -1: "走低"}
SHAPES = {f"{opened}{went}": f"{OPENED[opened]}{WENT[went]}" for opened in (1, -1, 0) for went in (1, 0, -1)}


def _percent(value: float) -> str:
    return f"{value * 100:g}"


def band_labels(limits: tuple[float, float, float]) -> list[str]:
    near, far, most = map(_percent, limits)
    side = lambda word: [f"{word} {near}～{far}%", f"{word} {far}～{most}%", f"{word} {most}% 以上"]
    return [*reversed(side("跌")), f"平盤 ±{near}%", *side("漲")]


def _band(moved: float, limits: tuple[float, float, float]) -> int:
    beyond = sum(abs(moved) >= limit for limit in limits)
    return FLAT + (beyond if moved > 0 else -beyond)


@dataclass
class Board:
    """A pair's day: how far each of MOVES stood from its last close, None where that is not known."""
    trade: Trade
    moved: dict[str, dict[str, float | None]]   # one of WHEN -> key -> move
    shapes: dict[str, str]                      # key -> one of SHAPES, where the day is known

    def traits(self, when: str) -> dict[str, str]:
        """What a choice is made by: the band of each move, the time, and the kind of day all three make."""
        moved = self.moved[when]
        bands = {key: _band(moved[key], limits) for key, _label, limits in MOVES if moved[key] is not None}
        found = {key: str(band) for key, band in bands.items()}
        if len(bands) == len(MOVES):
            found["kind"] = "".join(STATES[(band > FLAT) - (band < FLAT)] for band in bands.values())
        time = entry_band(self.trade.entry) if self.trade.timed else None
        return {**found, **{f"{key}{SHAPE}": shape for key, shape in self.shapes.items()}, **({"time": time} if time else {})}


def board_of(trade: Trade, paths: Mapping[str, tuple[list[Bar], float | None]]) -> Board:
    """`paths`: each of MOVES -> its bars of the day and the close before it."""
    moved: dict[str, dict[str, float | None]] = {when: {} for when in WHEN}
    shapes = {}
    for key, _label, limits in MOVES:
        bars, before = paths[key]
        known = bool(bars) and bool(before) and trade.timed
        # The minute of the entry is still under way: an index stood where the one before it ended.
        seen = next((bar[4] for bar in reversed(bars) if bar[0] < trade.entry), bars[0][1]) if known else 0.0
        moved["entry"][key] = (trade.entry_price if key == "stock" else seen) / before - 1 if known else None
        moved["close"][key] = bars[-1][4] / before - 1 if known else None
        if known:
            # A stock opens in its auction. An index is counted from the first prints after it: its first number is still
            # near the last close, and it has opened by the end of its first minute.
            opened, way = bars[0][1] if key == "stock" else bars[0][4], lambda move, flat=limits[0]: (move >= flat) - (move <= -flat)
            shapes[key] = f"{way(opened / before - 1)}{way(bars[-1][4] / opened - 1)}"
    return Board(trade, moved, shapes)


def _figures(boards: list[Board]) -> dict[str, Any]:
    profits, minutes = [item.trade.profit for item in boards], [item.trade.entry for item in boards if item.trade.timed]
    wins = sum(value > 0 for value in profits)
    return {"count": len(boards), "wins": wins, "win_rate": wins / len(boards) if boards else None, "profit": round(sum(profits)),
            "average": round(sum(profits) / len(profits)) if profits else None, "minute": median(minutes) if minutes else None, "pair_ids": [item.trade.id for item in boards]}


def _by_side(boards: list[Board]) -> dict[str, dict[str, Any]]:
    """The long pairs and the short ones of a group apart."""
    return {side: {key: value for key, value in _figures([item for item in boards if item.trade.short == short]).items() if key in ("count", "wins", "profit")}
            for side, short in (("long", False), ("short", True))}


def _kind_label(kind: str) -> str:
    return "、".join(f"{label}{state}" for (_key, label, _limits), state in zip(MOVES, kind))


def boards_answer(boards: Iterable[Board], asked: Mapping[str, str], when: str = "entry") -> dict[str, Any]:
    """`asked`: trait -> value chosen. Each trait's own values are counted among the pairs with the other chosen ones, so
    that another value shows what choosing it would give."""
    if when not in WHEN:
        raise ValueError(f"when must be one of {WHEN}, not {when!r}")
    choices = {**{key: {str(band): label for band, label in enumerate(band_labels(limits))} for key, _label, limits in MOVES},
               "time": {label: label for label, _low, _high in ENTRY_TIME_BANDS}, "kind": {kind: _kind_label(kind) for kind in KINDS},
               **{f"{key}{SHAPE}": SHAPES for key, _label, _limits in MOVES}}
    for key, value in asked.items():
        if value not in choices.get(key, {}):
            raise ValueError(f"no such choice: {key}={value!r}")
    known = [(item, item.traits(when)) for item in boards]
    like: Callable[[str], list[tuple[Board, dict[str, str]]]] = lambda skip: [(item, traits) for item, traits in known if all(traits.get(key) == value for key, value in asked.items() if key != skip)]

    def values(key: str) -> list[dict[str, Any]]:
        groups: dict[str, list[Board]] = defaultdict(list)
        for item, traits in like(key):
            if key in traits:
                groups[traits[key]].append(item)
        whole = sum(map(len, groups.values()))
        return [{"key": value, "label": label, "share": len(groups[value]) / whole if whole else None, **_figures(groups[value]), **_by_side(groups[value])} for value, label in choices[key].items()]

    chosen = like("")
    sides = []
    for key, short in (("long", False), ("short", True)):
        found = [item for item, _traits in chosen if item.trade.short == short]
        typical = {name: sorted(value for item in found if (value := item.moved[when][name]) is not None) for name, _label, _limits in MOVES}
        sides.append({"key": key, **_figures(found), "typical": {name: median(moves) if moves else None for name, moves in typical.items()},
                      "up": {name: sum(value > 0 for value in moves) / len(moves) if moves else None for name, moves in typical.items()}})

    def grid(key: str) -> list[dict[str, Any]]:
        cells: dict[tuple[str, str], list[Board]] = defaultdict(list)
        for item, traits in chosen:
            if key in traits and "time" in traits:
                cells[(traits["time"], traits[key])].append(item)
        return [{"label": time, "cells": [_figures(cells[(time, band)]) if (time, band) in cells else None for band in choices[key]]}
                for time in choices["time"] if any(row == time for row, _band_key in cells)]

    return {
        "when": when, "asked": dict(asked), "count": len(chosen), "unknown": sum(not {"market", "stock"} <= traits.keys() for _item, traits in chosen),
        "no_industry": sum("industry" not in traits and {"market", "stock"} <= traits.keys() for _item, traits in chosen), "sides": sides,
        "moves": [{"key": key, "label": label, "values": values(key)} for key, label, _limits in MOVES], "times": values("time"),
        "kinds": sorted(values("kind"), key=lambda kind: -kind["count"]),
        "shapes": [{"key": key, "label": label, "values": sorted(values(f"{key}{SHAPE}"), key=lambda shape: -shape["count"])} for key, label, _limits in MOVES],
        "grids": {key: grid(key) for key, _label, _limits in MOVES},
        "dots": [{"id": item.trade.id, "minute": item.trade.entry, "profit": round(item.trade.profit), **item.moved[when]} for item, _traits in chosen if item.trade.timed],
        "pairs": [item.trade.row for item, _traits in chosen],
    }
