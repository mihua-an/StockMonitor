"""第幾筆: how the first, the second, the third trade of a day went, and how each went after what came before it -- the first
lost and the other side taken, both won, three lost in a row. One 筆 is one decision (daytrade_stops.Round): entries added
to a position are part of it. A trade entered while the one before was still open did not follow its result, so the day's
sequence ends there."""
from __future__ import annotations

from typing import Any, Mapping

from service.account.daytrade_stops import Round

PLACES = (("1", "第 1 筆"), ("2", "第 2 筆"), ("3", "第 3 筆"), ("more", "第 4 筆以後"))
STEPS = 3
# What the trade after a loss was, against the lost one.
NEXT = (("turned", "同一檔，反向做"), ("same", "同一檔，同方向再做"), ("other", "換別檔"))


def _won(item: Round) -> str:
    return "W" if item.profit > 0 else "L"


def _figures(rounds: list[Round], group: list[Round] | None = None) -> dict[str, Any]:
    """`rounds`: the trades counted; `group`: with those they came after, all of them listed."""
    wins, total = sum(item.profit > 0 for item in rounds), sum(item.profit for item in rounds)
    everything = group if group is not None else rounds
    return {"count": len(rounds), "wins": wins, "win_rate": wins / len(rounds) if rounds else None, "profit": round(total), "average": round(total / len(rounds)) if rounds else None,
            "whole": round(sum(item.profit for item in everything)), "pair_ids": [pair_id for item in everything for pair_id in item.ids]}


def _sequence(rounds: list[Round]) -> list[Round]:
    """The day's trades up to the first entered before the one ahead of it was over."""
    out = rounds[:1]
    for item in rounds[1:]:
        if item.opened < out[-1].closed:
            break
        out.append(item)
    return out


def _next_kind(lost: Round, item: Round) -> str:
    if lost.trades[0].code != item.trades[0].code:
        return "other"
    return "same" if lost.trades[0].short == item.trades[0].short else "turned"


def order_answer(days: Mapping[str, list[Round]]) -> dict[str, Any]:
    """`days`: each day's rounds in the order they were entered, both sides of them."""
    ordered = [rounds for _day, rounds in sorted(days.items(), reverse=True)]
    of_place = {"1": [rounds[0] for rounds in ordered], "2": [rounds[1] for rounds in ordered if len(rounds) > 1], "3": [rounds[2] for rounds in ordered if len(rounds) > 2],
                "more": [item for rounds in ordered for item in rounds[3:]]}
    sequences = [_sequence(rounds) for rounds in ordered]

    def after(path: str) -> dict[str, Any]:
        """The next trade of the days that began with `path` (W a win, L a loss)."""
        size = len(path)
        found = [items for items in sequences if len(items) > size and "".join(map(_won, items[:size])) == path]
        return {"path": path, "stopped": sum("".join(map(_won, items)) == path for items in sequences), **_figures([items[size] for items in found], [item for items in found for item in items[:size + 1]])}

    def through(path: str) -> dict[str, Any]:
        """The days whose first trades went exactly `path`, whatever came after."""
        size = len(path)
        found = [items[:size] for items in sequences if len(items) >= size and "".join(map(_won, items[:size])) == path]
        members = [item for items in found for item in items]
        return {"path": path, "days": len(found), "profit": round(sum(item.profit for item in members)), "last": round(sum(items[-1].profit for items in found)), "pair_ids": [pair_id for item in members for pair_id in item.ids]}

    lost = [items[:2] for items in sequences if len(items) > 1 and _won(items[0]) == "L"]
    paths = [""]
    for _step in range(STEPS):
        paths = [path + result for path in paths for result in "WL"]
    return {
        "days": len(ordered), "places": [{"key": key, "label": label, **_figures(of_place[key])} for key, label in PLACES],
        "after": [after(path) for path in ("W", "L", "WW", "WL", "LW", "LL")],
        "lost_next": [{"key": key, "label": label, **_figures([item for _first, item in chosen], [item for both in chosen for item in both]),
                       "won": _figures([], [item for both in chosen if _won(both[1]) == "W" for item in both]), "lost": _figures([], [item for both in chosen if _won(both[1]) == "L" for item in both])}
                      for key, label in NEXT for chosen in [[both for both in lost if _next_kind(*both) == key]]],
        "paths": [through(path) for path in ("WW", "WL", "LW", "LL", *paths)],
        "pairs": [trade.row for rounds in ordered for item in rounds for trade in item.trades],
    }
