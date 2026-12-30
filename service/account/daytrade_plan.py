"""調整試算: the ledger's own 當沖 traded again with some habits changed -- what that would have added and, in the same
trades, what it would have cost. Each change is a rule that could be followed at the time: it uses only what was known by
then, the results of the earlier trades of the day being the changed ones. Changes that are on together act together: a pair
is left at whichever of them it met first, also while a winner is held on for longer than it was."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, fields, replace
from itertools import combinations
from typing import Any, Mapping, NamedTuple

from service.account.accounting_core import AccountingCore
from service.account.daytrade_entries import WINDOWS, moved_before, state_of
from service.account.daytrade_holding import MINUTES, PERCENTS, TURNS, Tried, minutes_held
from service.account.daytrade_markets import AVOIDABLE, avoidable, read_asked
from service.account.daytrade_path import held_past, left_later, moved_by
from service.account.daytrade_scope import Scope
from service.account.daytrade_stops import BEST, REACTION_MINUTES, STOP_CHOICES, Bar, Round, Trade, cumulative, filled, net_at
from service.account.trade_metrics import ENTRY_TIME_BANDS, entry_band

ROUNDS = (1, 2, 3, 4, 5)
LOSSES = (1, 2, 3)
BANDS = tuple(band[0] for band in ENTRY_TIME_BANDS)
# When a side is not traded: always, or by how 大盤 / the stock stood at the entry (daytrade_entries.WINDOWS["day"]).
WHEN = ("always", "market_strong", "market_weak", "stock_strong", "stock_weak")

# The changes in the page's order, with the values each can take. A change of several values is a set of them.
NUMBERS: dict[str, tuple[int, ...]] = {"stop": STOP_CHOICES, "percent": PERCENTS, "take": STOP_CHOICES, "trail": STOP_CHOICES, "back": STOP_CHOICES, "cut": MINUTES, "longer_long": MINUTES, "longer_short": MINUTES, "rounds": ROUNDS, "losses": LOSSES}
SETS: dict[str, tuple[str, ...]] = {"no_long": WHEN, "no_short": WHEN, "bands": BANDS}
# Which pairs `cut` takes out at its minute (daytrade_holding.WAYS).
CUTS = ("losing", "notyet", "under", "any")
CHOICES = {"turn": TURNS, "cut_way": CUTS}
# How a request says a set has nothing in it.
NONE = "none"
CHANGES = ("stop", "turn", "percent", "take", "trail", "back", "cut", "longer_long", "longer_short", "avoid", "no_long", "no_short", "bands", "rounds", "losses")
# The changes that say when a pair is left.
LEAVING = frozenset({"stop", "percent", "take", "trail", "back", "cut"})
# The changes that keep a pair from being entered at all.
REFUSALS = frozenset({"avoid", "no_long", "no_short", "bands", "rounds", "losses"})


def read_avoid(text: str) -> frozenset[tuple[str, str]]:
    """One kind of day and moment not to trade in, `trait.value` joined by "+": every one of them must hold."""
    traits = read_asked(dict(part.split(".", 1) for part in text.split("+")))
    if not traits or not traits.keys() <= AVOIDABLE:
        raise ValueError(f"cannot be told at the entry: {text!r}")
    return frozenset(traits.items())


@dataclass(frozen=True)
class Plan:
    """What each change is set to, and the ones that are `on`. The values here are what 調整試算 opens with."""
    stop: int = 5
    turn: str = "stop"
    percent: int = 100
    take: int = 10
    trail: int = 5
    back: int = 5
    cut: int = 60
    cut_way: str = "losing"
    longer_long: int = 25
    longer_short: int = 25
    avoid: frozenset[frozenset[tuple[str, str]]] = frozenset()
    rounds: int = 2
    losses: int = 1
    no_long: frozenset[str] = frozenset({"market_strong"})
    no_short: frozenset[str] = frozenset({"stock_weak"})
    bands: frozenset[str] = frozenset({BANDS[0]})
    on: frozenset[str] = frozenset()

    @classmethod
    def read(cls, asked: Mapping[str, str]) -> "Plan":
        """The plan a request names, comma-separated where it is a set; what it leaves out is as above."""
        values: dict[str, Any] = {}
        for key, text in asked.items():
            if key in NUMBERS:
                values[key] = int(text)
                allowed = values[key] in NUMBERS[key]
            elif key in CHOICES:
                values[key], allowed = text, text in CHOICES[key]
            elif key == "avoid":
                values[key], allowed = frozenset() if text == NONE else frozenset(read_avoid(part) for part in text.split(",")), True
            elif key in SETS or key == "on":
                values[key] = frozenset() if text == NONE else frozenset(text.split(","))
                allowed = values[key] <= set(CHANGES if key == "on" else SETS[key])
            else:
                raise ValueError(f"no such change: {key!r}")
            if not allowed:
                raise ValueError(f"{key} cannot be {text!r}")
        return cls(**values)

    def named(self) -> dict[str, str]:
        """The plan as a request names it: what `read` reads."""
        def text(key: str, value: Any) -> str:
            if not isinstance(value, frozenset):
                return str(value)
            parts = ("+".join(sorted(f"{trait}.{state}" for trait, state in kind)) for kind in value) if key == "avoid" else value
            return ",".join(sorted(parts)) or NONE
        return {field.name: text(field.name, getattr(self, field.name)) for field in fields(self)}


@dataclass
class _Facts:
    """What each change needs to know of a pair, read once from its path."""
    left: dict[str, dict[int, Any]]         # daytrade_holding.Held.left
    turns: dict[tuple[int, str], tuple[float, float]]   # ticks and one of TURNS -> when the other side was over, what it made
    longer: dict[int, tuple[float, float]]  # minutes held on after the exit -> when, the result there
    further: dict[str, dict[int, Any]]      # `left` and `turns` of a winner that is not sold when it was
    further_turns: dict[tuple[int, str], tuple[float, float]]
    when: frozenset[str]
    band: str | None
    traits: frozenset[tuple[str, str]]


class Made(NamedTuple):
    """A pair under a plan: what it made, the changes that touched it, when it was over (None: not entered, or not known)."""
    value: float
    by: list[str]
    left: float | None = None


# The changes that say when a pair is left, in the order they are taken to come first in the same moment: a stop before a
# profit. Each with the way of daytrade_holding.WAYS it is.
LEAVES = (("stop", lambda plan: "stop"), ("percent", lambda plan: "percent"), ("take", lambda plan: "take"), ("trail", lambda plan: "trail"), ("back", lambda plan: "back"), ("cut", lambda plan: plan.cut_way))
# What the grid of two changes shows of each: enough to see which way it goes.
GRID = {**{key: (1, 2, 3, 5, 7, 10, 15, 20, 30) for key in ("stop", "take", "trail", "back")}, **{key: (5, 10, 15, 25, 40, 60, 90, 120, 240) for key in ("cut", "longer_long", "longer_short")},
        "percent": (50, 75, 100, 150, 200, 250, 300, 400, 500), "rounds": ROUNDS, "losses": LOSSES}


class Simulator:
    """The ledger's pairs and their paths, ready to be traded again under any plan."""

    def __init__(self, core: AccountingCore, trades: list[Trade], days: dict[str, list[Round]], market: Mapping[str, list[Bar]],
                 tried: Tried, traits: Mapping[int, Mapping[str, str]]) -> None:
        """`traits`: daytrade_markets.Markets.traits."""
        self.trades = sorted(trades, key=lambda trade: (trade.date, trade.entry if trade.entry is not None else -1, trade.id))
        self._days = days
        self._core, self._slip = core, tried.slip
        self._facts = {trade.id: self._read(core, trade, market.get(trade.date, []), tried, traits.get(trade.id, {})) for trade in trades}

    @staticmethod
    def _read(core: AccountingCore, trade: Trade, index: list[Bar], tried: Tried, traits: Mapping[str, str]) -> _Facts:
        longer, when, held = {}, set(), tried.held.get(trade.id)
        whole = lambda turned: {(ticks, end): (legs[-1][0], sum(made for _over, made in legs)) for ticks in STOP_CHOICES for end in TURNS if (legs := turned.get((trade.id, ticks, end)))}
        if held:
            if held.further:
                for step in MINUTES:
                    later = left_later(trade, step)
                    if later:
                        longer[step] = (later[0], net_at(core, trade, filled(core, trade.code, trade.side, later[1], tried.slip)))
            for name, moved in (("market", moved_before(index, trade.entry)), ("stock", moved_by(trade))):
                if moved is not None:
                    when.add(f"{name}_{state_of(moved, WINDOWS['day'][name])}")
        return _Facts(held.left if held else {}, whole(tried.turned), longer, held.further.left if held and held.further else {}, whole(tried.further), frozenset({"always", *when}), entry_band(trade.entry) if trade.timed else None, frozenset(traits.items()))

    def _met(self, plan: Plan, trade: Trade) -> list[tuple[float, float, str]]:
        """Every change that says to leave the pair, while it is held as `plan` holds it: when, what it makes, which; the
        first of them is what happens."""
        facts, longer = self._facts[trade.id], "longer_short" if trade.short else "longer_long"
        kept = facts.longer.get(getattr(plan, longer)) if longer in plan.on else None
        ways, found = facts.further if kept else facts.left, []
        for key, way_of in LEAVES:
            left = ways.get(way_of(plan), {}).get(getattr(plan, key)) if key in plan.on else None
            if left and (kept is None or left.minute <= kept[0]):
                found.append((left.minute, left.made, key))
        if kept:
            found.append((*kept, longer))
        return sorted(found, key=lambda item: item[0])

    def _leave(self, plan: Plan, trade: Trade) -> tuple[float | None, float, list[str]]:
        """When the pair is over under `plan`, what it made, and the changes that made it so."""
        met, facts = self._met(plan, trade), self._facts[trade.id]
        if not met:
            return trade.closed if trade.timed else trade.exit, trade.profit, []
        left, value, why = met[0]
        kept = [key for _when, _made, key in met if key.startswith("longer")]
        by = [why, *(key for key in kept if key != why and left > trade.over)]   # left after its real exit: both made it so
        other = (facts.further_turns if kept else facts.turns).get((plan.stop, plan.turn)) if why == "stop" and "turn" in plan.on else None
        return (other[0], value + other[1], ["stop", "turn", *by[1:]]) if other else (left, value, by)

    def _not_entered(self, plan: Plan, trade: Trade) -> str:
        facts, side = self._facts[trade.id], "no_short" if trade.short else "no_long"
        if side in plan.on and getattr(plan, side) & facts.when:
            return side
        if "avoid" in plan.on and any(kind <= facts.traits for kind in plan.avoid):
            return "avoid"
        return "bands" if "bands" in plan.on and facts.band in plan.bands else ""

    def results(self, plan: Plan) -> dict[int, Made]:
        """Each pair's result under `plan`, with the changes that touched it."""
        out: dict[int, Made] = {}

        def trade_it(trade: Trade) -> float | None:
            left, value, by = self._leave(plan, trade)
            out[trade.id] = Made(value, by, left)
            return left

        for rounds in self._days.values():
            done: list[tuple[float, float]] = []   # the day's rounds so far: when each was over, what it made
            for item in rounds:
                entered = []
                for trade in item.trades:
                    why = self._not_entered(plan, trade)
                    if why:
                        out[trade.id] = Made(0.0, [why])
                    else:
                        entered.append(trade)
                if not entered:
                    continue
                losses = sum(made < 0 for over, made in done if over <= item.opened)
                refused = "rounds" if "rounds" in plan.on and len(done) >= plan.rounds else "losses" if "losses" in plan.on and losses >= plan.losses else ""
                if refused:
                    out.update({trade.id: Made(0.0, [refused]) for trade in entered})
                    continue
                over = max(trade_it(trade) for trade in entered)
                done.append((over, sum(out[trade.id][0] for trade in entered)))
        for trade in self.trades:   # without its times a pair has no place in its day: only its side and its size are known
            if trade.id not in out:
                why = self._not_entered(plan, trade)
                if why:
                    out[trade.id] = Made(0.0, [why])
                else:
                    trade_it(trade)
        return out

    def broken(self, plan: Plan) -> dict[int, tuple[list[str], float]]:
        """The pairs that did not keep to `plan`: which of it, and what keeping to it would have changed. One that was out
        within REACTION_MINUTES of when it should have been kept to it. A stop kept to but for its 滑價 leaves the rest of
        `plan` to ask."""
        results, out = self.results(plan), {}
        beside = self.results(replace(plan, on=plan.on - {"stop", "turn"}))
        for trade in self.trades:
            made = results[trade.id]
            if "stop" in made.by and not held_past(self._core, trade, plan.stop, self._slip):
                made = beside[trade.id]
            by = [key for key in made.by if key not in LEAVING or trade.over - made.left > REACTION_MINUTES]
            if by:
                out[trade.id] = (by, made.value - trade.profit)
        return out

    def net(self, plan: Plan, trades: list[Trade]) -> int:
        """What `plan` changes over `trades`."""
        return self._sums(self.results(plan), trades)["net"]

    @staticmethod
    def _sums(results: dict[int, Made], trades: list[Trade]) -> dict[str, Any]:
        """Both sides of a plan over `trades`: what it adds (a loss made smaller, a win made larger) and what it costs."""
        dates = sorted({trade.date for trade in trades})
        parts, middle = defaultdict(float), dates[len(dates) // 2] if dates else ""
        changes, first = [], 0.0
        for trade in trades:
            change = results[trade.id][0] - trade.profit
            parts[("won" if trade.profit > 0 else "lost") + ("_more" if change > 0 else "_less")] += change
            first += change if trade.date < middle else 0.0
            changes.append(change)
        net, touched = sum(changes), [change for change in changes if round(change)]
        return {"gain": round(sum(change for change in changes if change > 0)), "cost": round(sum(change for change in changes if change < 0)), "net": round(net),
                "less_lost": round(parts["lost_more"]), "more_won": round(parts["won_more"]), "less_won": round(parts["won_less"]), "more_lost": round(parts["lost_less"]),
                "first_half": round(first), "second_half": round(net - first), "without_best": round(sum(sorted(changes)[:-BEST])) if len(changes) > BEST else 0,
                "touched": len(touched)}

    def _other_side(self, plan: Plan, trades: list[Trade]) -> dict[str, Any]:
        """The holdings taken on the other side at `plan`'s stop, by themselves: what they add to only stopping."""
        made = [facts.turns[key][1] for facts in (self._facts[trade.id] for trade in trades) if (key := (plan.stop, plan.turn)) in facts.turns]
        return {"count": len(made), "wins": sum(value > 0 for value in made), "made": round(sum(made)), "without_best": round(sum(sorted(made)[:-BEST]))}

    def _held(self, plan: Plan, trades: list[Trade]) -> dict[str, Any]:
        """How long the winners of each side were held, and how long they would be by its `longer` (however else they are left)."""
        out = {}
        for key, short in (("longer_long", False), ("longer_short", True)):
            winners = [trade for trade in trades if trade.covered and trade.profit > 0 and trade.short == short]
            after = [self._facts[trade.id].longer.get(getattr(plan, key), (trade.over, 0))[0] - trade.start for trade in winners]
            out[key] = {"count": len(winners), **minutes_held(winners), "after": sum(after) / len(after) if after else None}
        covered = [trade for trade in trades if trade.covered]
        return {**out, "cut": {"count": len(covered), **minutes_held(covered)}}

    def _grid(self, plan: Plan, pair: tuple[str, ...], trades: list[Trade]) -> dict[str, Any] | None:
        """Two of the changes that are on, each at several values, with everything else that is on: what every two of them
        come to. `pair`: which two; the first two when it does not say."""
        numbers = [key for key in CHANGES if key in plan.on and key in GRID]
        if len(numbers) < 2:
            return None
        row, column = pair if len(pair) == 2 and set(pair) <= set(numbers) else numbers[:2]
        values = {key: sorted({*GRID[key], getattr(plan, key)}) for key in (row, column)}
        cells = [[self._sums(self.results(replace(plan, **{row: across, column: down})), trades) for down in values[column]] for across in values[row]]
        return {"pairs": [list(two) for two in combinations(numbers, 2)], "row": row, "column": column, "rows": values[row], "columns": values[column],
                "cells": [[{key: cell[key] for key in ("net", "touched", "without_best")} for cell in line] for line in cells]}

    def answer(self, plan: Plan, scope: Scope = Scope(), pair: tuple[str, ...] = ()) -> dict[str, Any]:
        """`plan` with everything that is on; each change alone (turning with the stop it needs), and what each adds to the
        others that are on; and each number that is on at every value it can take, the others staying. All of it over the days of `scope`, with what the same change does on the other
        days beside it: a value chosen on some days is only worth something if it holds on the rest."""
        counted = [trade for trade in self.trades if scope.on_side(trade.row) and not scope.left_out(trade.row)]
        inside, outside = ([trade for trade in counted if scope.in_days(trade.row) == held] for held in (True, False))

        def only(key: str, **value: Any) -> dict[str, Any]:
            results = self.results(replace(plan, on=frozenset({"stop", key} if key == "turn" else {key}), **value))
            return {**self._sums(results, inside), "outside": self._sums(results, outside)["net"] if outside else None}

        def at_each(key: str, number: str, values: tuple[int, ...]) -> list[dict[str, Any]]:
            if key not in plan.on:
                return [{"value": value, "net": None, "outside": None} for value in values]
            found = [(value, self.results(replace(plan, **{number: value}))) for value in values]
            return [{"value": value, "net": self._sums(made, inside)["net"], "outside": self._sums(made, outside)["net"] if outside else None} for value, made in found]

        def beside(key: str) -> int:
            """What the plan makes with `key` beyond what it makes without it."""
            return result["net"] - self._sums(self.results(replace(plan, on=plan.on - ({"stop", "turn"} if key == "stop" else {key}))), inside)["net"]

        def figures(trades: list[Trade]) -> dict[str, Any]:
            return {"profit": round(sum(trade.profit for trade in trades)), "count": len(trades), "days": len({trade.date for trade in trades}), "wins": sum(trade.profit > 0 for trade in trades)}

        results, dates = self.results(plan), sorted({trade.date for trade in inside})
        made, result = [results[trade.id] for trade in inside], self._sums(results, inside)
        kept = [item.value for item in made if not REFUSALS & set(item.by)]
        series = lambda value_of: cumulative(dates, ((trade.date, value_of(trade)) for trade in inside))
        net = sum(results[trade.id][0] - trade.profit for trade in inside)
        changed = []
        for trade in sorted((trade for trade in inside if results[trade.id].by), key=lambda trade: -abs(results[trade.id][0] - trade.profit)):
            value, by, _left = results[trade.id]
            net -= value - trade.profit
            # `rest`: what the plan still adds without this pair and every one that changes more.
            changed.append({"id": trade.id, "result": round(value), "change": round(value - trade.profit), "by": by, "rest": round(net), "met": [{"key": key, "at": when, "result": round(value)} for when, value, key in self._met(plan, trade)] if LEAVING & set(by) or "turn" in by or any(key.startswith("longer") for key in by) else []})
        return {
            "actual": figures(inside), "outside": {**figures(outside), "net": self._sums(results, outside)["net"]} if outside else None,
            "result": {**result, "profit": round(sum(item.value for item in made)), "count": len(kept), "wins": sum(value > 0 for value in kept)},
            "alone": {key: only(key) for key in CHANGES if key in plan.on}, "beside": {key: beside(key) for key in CHANGES if key in plan.on} if len(plan.on) > 1 else {},
            "held": self._held(plan, inside), "grid": self._grid(plan, pair, inside),
            "values": {key: at_each(key, key, values) for key, values in NUMBERS.items()},
            # Turning has no number of its own: its results are by the stop it turns at.
            "turns": at_each("turn", "stop", STOP_CHOICES), "other_side": self._other_side(plan, inside),
            "sets": {key: list(values) for key, values in SETS.items()},
            "traits": avoidable(),
            "dates": dates, "curves": {"actual": series(lambda trade: trade.profit), "result": series(lambda trade: results[trade.id][0])},
            "trades": changed,
        }
