"""進場: what the days and moments the ledger day-traded were like -- the winning pairs beside the losing ones -- and
the same of only those that were like a day the user describes.

A trait marked `before` could be seen when the pair was entered, so it can be asked of a new day; the others were known
only afterwards."""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date
from typing import Any, Iterable, Mapping

from service.account.daytrade_entries import WINDOWS, moved_before, state_of
from service.account.daytrade_holding import HELD, held_band
from service.account.daytrade_path import moved_by, seen_before
from service.account.daytrade_scope import Scope
from service.account.daytrade_stops import Bar, Round, Trade

WEEKDAYS = ("週一", "週二", "週三", "週四", "週五")
# A day of 大盤 from its open to its close.
DAY_MOVE = 0.005
PATH_STEP = 5
SESSION = (540, 810)


@dataclass(frozen=True)
class Trait:
    key: str
    label: str
    values: tuple[tuple[str, str], ...]
    before: bool = True


STATES = (("strong", "變強"), ("flat", "沒什麼動"), ("weak", "變弱"))
TRAITS = (
    Trait("side", "多空", (("long", "多單"), ("short", "空單"))),
    Trait("index", "進場時大盤", STATES),
    Trait("stock", "進場時個股", STATES),
    Trait("swing", "進場前個股高低差", (("small", "3% 以內"), ("middle", "3～6%"), ("large", "超過 6%"))),
    Trait("time", "進場時間", (("open", "09:00～09:30"), ("half", "09:30～10:00"), ("ten", "10:00～11:00"), ("late", "11:00 以後"))),
    Trait("weekday", "星期", tuple((str(index), label) for index, label in enumerate(WEEKDAYS))),
    Trait("order", "當天第幾次", (("1", "第 1 次"), ("2", "第 2 次"), ("3", "第 3 次以後"))),
    Trait("previous", "當天前一次", (("none", "還沒做過"), ("won", "賺"), ("lost", "賠"))),
    Trait("amount", "投入金額", (("small", "10 萬以下"), ("middle", "10～20 萬"), ("large", "超過 20 萬"))),
    Trait("held", "抱多久", tuple((key, label) for key, label, _most in HELD), before=False),
    Trait("day", "大盤整天", (("strong", "上漲"), ("flat", "沒什麼動"), ("weak", "下跌")), before=False),
)
_BY_KEY = {trait.key: trait for trait in TRAITS}
# Where a pair stands in its day is a question of the day's rhythm, not of the market.
RHYTHM = ("order", "previous")
# The traits that say what kind of day and moment it is as a pair is entered: those a rule can keep out of.
AVOIDABLE = frozenset(trait.key for trait in TRAITS if trait.before and trait.key not in RHYTHM)


def avoidable() -> dict[str, dict[str, Any]]:
    """What each trait of AVOIDABLE and its values are called."""
    return {trait.key: {"label": trait.label, "values": dict(trait.values)} for trait in TRAITS if trait.key in AVOIDABLE}


def read_asked(asked: Mapping[str, str]) -> dict[str, str]:
    """The traits a request picks, one value each."""
    for key, value in asked.items():
        if key not in _BY_KEY or value not in dict(_BY_KEY[key].values):
            raise ValueError(f"no such trait: {key!r} = {value!r}")
    return dict(asked)


def _band(value: float, first: float, second: float, names: tuple[str, str, str]) -> str:
    return names[0] if value <= first else names[1] if value <= second else names[2]


def _swing(trade: Trade) -> float | None:
    seen = [price for _when, price in seen_before(trade)]
    return max(seen) / min(seen) - 1 if seen else None


def _share(part: int, whole: int) -> float | None:
    return part / whole if whole else None


def _keeping_out(key: str, value: str) -> dict[str, str] | None:
    if key in AVOIDABLE:
        return {"on": "avoid", "avoid": f"{key}.{value}"}
    return {("order", "2"): {"on": "rounds", "rounds": "1"}, ("order", "3"): {"on": "rounds", "rounds": "2"}, ("previous", "lost"): {"on": "losses", "losses": "1"},
            ("held", "middle"): {"on": "cut", "cut": "15", "cut_way": "losing"}, ("held", "long"): {"on": "cut", "cut": "60", "cut_way": "losing"}}.get((key, value))


class Markets:
    """The ledger's pairs with their traits, ready to be asked about."""

    def __init__(self, trades: Iterable[Trade], days: Mapping[str, list[Round]], market: Mapping[str, list[Bar]]) -> None:
        # Without its day's path a pair says nothing about the market it was in.
        self._trades = sorted((trade for trade in trades if trade.covered), key=lambda trade: (trade.date, trade.entry, trade.id), reverse=True)
        self._market = market
        places = {trade.id: (index, max((other for other in rounds if other.closed <= item.opened), key=lambda other: other.closed, default=None))
                  for rounds in days.values() for index, item in enumerate(rounds) for trade in item.trades}
        self.traits = {trade.id: self._read(trade, *places[trade.id]) for trade in self._trades}

    def _read(self, trade: Trade, place: int, previous: Round | None) -> dict[str, str]:
        index, rule = self._market.get(trade.date, []), WINDOWS["day"]
        found = {
            "side": "short" if trade.short else "long",
            "time": "open" if trade.entry < 570 else "half" if trade.entry < 600 else "ten" if trade.entry < 660 else "late",
            "weekday": str(date.fromisoformat(trade.date).weekday()),
            "order": str(min(place + 1, 3)),
            "previous": "none" if previous is None else "won" if previous.profit > 0 else "lost",
            "amount": _band(float(trade.row["invested_amount"]), 100_000, 200_000, ("small", "middle", "large")),
            "held": held_band(trade),
        }
        for key, kind, moved in (("index", "market", moved_before(index, trade.entry)), ("stock", "stock", moved_by(trade))):
            if moved is not None:
                found[key] = state_of(moved, rule[kind])
        swing = _swing(trade)
        if swing is not None:
            found["swing"] = _band(swing, 0.03, 0.06, ("small", "middle", "large"))
        if index and index[0][1]:
            found["day"] = state_of(index[-1][4] / index[0][1] - 1, DAY_MOVE)
        return found

    @staticmethod
    def _figures(trades: list[Trade]) -> dict[str, Any]:
        won, lost, by_day = [], [], defaultdict(float)
        for trade in trades:
            (won if trade.profit > 0 else lost).append(trade.profit)
            by_day[trade.date] += trade.profit
        total, mean = sum(won) + sum(lost), lambda values: round(sum(values) / len(values)) if values else None
        return {"count": len(trades), "wins": len(won), "days": len(by_day), "profit": round(total), "win_rate": _share(len(won), len(trades)),
                "average": mean(won + lost), "average_win": mean(won), "average_loss": mean(lost)}

    def _paths(self, trades: list[Trade], bars_of: Mapping[Any, list[Bar]], key_of: Any) -> dict[str, Any]:
        """The average way from the open over the session, of the days (or stock days) these pairs won on and lost on."""
        made: dict[Any, float] = defaultdict(float)
        for trade in trades:
            made[key_of(trade)] += trade.profit
        out = {}
        for name, won in (("won", True), ("lost", False)):
            paths = [bars for key, profit in made.items() if (profit > 0) == won and (bars := bars_of.get(key)) and bars[0][1]]
            points = []
            for minute in range(SESSION[0], SESSION[1] + 1, PATH_STEP):
                moves = [next((bar[4] for bar in reversed(bars) if bar[0] <= minute), bars[0][1]) / bars[0][1] - 1 for bars in paths]
                points.append([minute, sum(moves) / len(moves)] if moves else None)
            out[name] = {"count": len(paths), "points": points if paths else []}
        return out

    def like(self, asked: Mapping[str, str], scope: Scope) -> list[Trade]:
        return [trade for trade in scope.of(self._trades) if asked.items() <= self.traits[trade.id].items()]

    def groups(self, scope: Scope, stopped: Mapping[int, Any], ticks: int) -> list[dict[str, Any]]:
        """Every value of every trait as a group of the pairs, and those that touched the stop of `ticks` (`stopped`: their
        ids), the largest loss first. A pair stands in many groups, so they do not add up. `plan`: the change of
        daytrade_plan that keeps out of it, None when there is none."""
        trades, out = scope.of(self._trades), []

        def add(key: str, value: str, label: str, inside: list[Trade], plan: dict[str, str] | None) -> None:
            if inside:
                chosen = {trade.id for trade in inside}
                out.append({"key": key, "value": value, "label": label, **self._figures(inside), "plan": plan, "pair_ids": sorted(chosen)})

        for trait in TRAITS:
            for value, label in trait.values:
                # 大盤整天 is known only afterwards, and the first of the day is told by `order`.
                if trait.key != "day" and (trait.key, value) != ("previous", "none"):
                    add(trait.key, value, f"{trait.label}：{label}", [trade for trade in trades if self.traits[trade.id].get(trait.key) == value], _keeping_out(trait.key, value))
        add("stop", str(ticks), f"碰到 {ticks} Tick 停損", [trade for trade in trades if trade.id in stopped], {"on": "stop", "stop": str(ticks)})
        return sorted(out, key=lambda item: item["profit"])

    def answer(self, asked: Mapping[str, str], scope: Scope = Scope()) -> dict[str, Any]:
        """The pairs with every asked trait; and each trait's values among the pairs with the other asked ones, so that
        choosing another value of a trait shows what it would give."""
        counted = scope.of(self._trades)
        like = lambda skip: [trade for trade in counted if all(self.traits[trade.id].get(key) == value for key, value in asked.items() if key != skip)]
        chosen, traits = like(""), []
        for trait in TRAITS:
            groups: dict[str, list[Trade]] = defaultdict(list)
            for trade in like(trait.key):
                groups[self.traits[trade.id].get(trait.key, "")].append(trade)
            known = [trade for key, _label in trait.values for trade in groups[key]]
            wins = sum(trade.profit > 0 for trade in known)
            values = []
            for key, label in trait.values:
                figures = self._figures(groups[key])
                values.append({"key": key, "label": label, **figures, "share": _share(figures["count"], len(known)),
                               "won_share": _share(figures["wins"], wins), "lost_share": _share(figures["count"] - figures["wins"], len(known) - wins),
                               "pair_ids": [trade.id for trade in groups[key]]})
            counts = Counter({value["key"]: value["count"] for value in values})
            traits.append({"key": trait.key, "label": trait.label, "before": trait.before, "usual": counts.most_common(1)[0][0] if known else "", "values": values})
        stocks = {(trade.date, trade.code): trade.bars for trade in chosen}
        return {"rules": {**{key: WINDOWS["day"][key] for key in ("market", "stock")}, "day": DAY_MOVE}, "asked": dict(asked), "result": self._figures(chosen), "traits": traits,
                "paths": {"market": self._paths(chosen, self._market, lambda trade: trade.date), "stock": self._paths(chosen, stocks, lambda trade: (trade.date, trade.code))},
                "pair_ids": [trade.id for trade in chosen]}
