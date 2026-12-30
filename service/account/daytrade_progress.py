"""What the 當沖 pairs did minute by minute, added up: every pair with how it set off and came out (每一筆), which way they
went and how soon (出方向), when they came to a profit and what became of those that had not (多久賺錢), and what holding on
after leaving would have added (後續走勢). Each pair's own minutes are daytrade_course.py's."""
from __future__ import annotations

from collections import defaultdict
from math import ceil
from statistics import median
from typing import Any, Callable, Iterable, Mapping

from service.account.accounting_core import AccountingCore
from service.account.daytrade_course import AHEAD, BETWEEN, FIRST, KINDS, LONGEST, LOSING, Course
from service.account.daytrade_holding import WAYS, Tried
from service.account.daytrade_stops import Trade, filled, net_at

# How long something took: (key, label, up to this many minutes).
TOOK = (("m1", "1 分內", 1), ("m5", "1～5 分", 5), ("m15", "5～15 分", 15), ("m30", "15～30 分", 30), ("m60", "30～60 分", 60), ("more", "更久", None))
RESULTS = (("won", "賺錢的單"), ("lost", "賠錢的單"))
# The minutes looked at: of the whole session, of what a pair stood at against how it ended, and of which way it went.
SESSION, JUDGED, SETTLING, SETTING_OFF, STEPS_A_MINUTE = 270, 120, 60, 15, 12
OPEN, CLOSE = 540, 810
AT = 60

Pairs = list[tuple[Trade, Course]]


def _ids(pairs: Iterable[tuple[Trade, Course]]) -> list[int]:
    return [trade.id for trade, _course in pairs]


def _profit(pairs: Iterable[tuple[Trade, Course]]) -> int:
    return round(sum(trade.profit for trade, _course in pairs))


def _wins(pairs: Iterable[tuple[Trade, Course]]) -> int:
    return sum(trade.profit > 0 for trade, _course in pairs)


def _middle(values: Iterable[float | None]) -> float | None:
    known = [value for value in values if value is not None]
    return median(known) if known else None


def _group(pairs: Pairs) -> dict[str, Any]:
    return {"count": len(pairs), "wins": _wins(pairs), "profit": _profit(pairs), "pair_ids": _ids(pairs)}


def took_band(minutes: float | None) -> str | None:
    return None if minutes is None else next(key for key, _label, most in TOOK if most is None or minutes <= most)


def firsts_of(pairs: Iterable[tuple[Trade, Course]]) -> dict[str, int]:
    """How many set off each way."""
    counts = dict.fromkeys((key for key, _label in FIRST), 0)
    for _trade, course in pairs:
        counts[course.first] += 1
    return counts


# ---- 每一筆

# The ways the pairs are divided, each with the band a pair is in: (key, title, its values, whose it is).
_BANDS = tuple((key, label) for key, label, _most in TOOK)
# When a pair first stood on a side, and which.
_SIDED = tuple((f"{side}_{key}", f"{way} {label}") for side, way in (("up", "往賺"), ("wrong", "往賠")) for key, label in _BANDS)


# How many times a pair came to a profit; the last of them and more.
_TIMES = (("0", "0 次"), ("1", "1 次"), ("2", "2 次"), ("3", "3 次"), ("4", "4 次以上"))


def _first_side(course: Course) -> str | None:
    band = took_band(course.first_at)
    return band and f"{'up' if course.right else 'wrong'}_{band}"


SPLITS: tuple[tuple[str, str, tuple[tuple[str, str], ...], Callable[[Trade, Course], str | None]], ...] = (
    ("first", "一進場", FIRST, lambda _trade, course: course.first),
    ("won_at", "賺錢的單，第一次出方向", _SIDED, lambda trade, course: _first_side(course) if trade.profit > 0 else None),
    ("lost_at", "賠錢的單，第一次出方向", _SIDED, lambda trade, course: None if trade.profit > 0 else _first_side(course)),
    ("kind", "整個過程", KINDS, lambda _trade, course: course.kind),
    ("ups", "中途賺到幾次", _TIMES, lambda _trade, course: str(min(course.ups, len(_TIMES) - 1))),
    ("took", "賠多久才賺錢", _BANDS, lambda _trade, course: took_band(course.took)),
    ("stay", "賺多久又賠", _BANDS, lambda _trade, course: took_band(course.stay)),
)


def read_splits(asked: Mapping[str, str]) -> dict[str, str]:
    for key, value in asked.items():
        values = next((values for name, _title, values, _of in SPLITS if name == key), None)
        if values is None or value not in dict(values):
            raise ValueError(f"no such choice: {key}={value!r}")
    return dict(asked)


def _shares(pairs: Pairs) -> list[dict[str, Any]]:
    """The figures over the list: each a share of some of the pairs, or the time in the middle of them."""
    share = lambda key, label, of, inside: {"key": key, "label": label, "of": len(of), **_group([pair for pair in of if inside(*pair)])}
    middle = lambda key, label, of, value: {"key": key, "label": label, "minutes": _middle(value(*pair) for pair in of), **_group(of)}
    right, won, lost = [pair for pair in pairs if pair[1].right], [pair for pair in pairs if pair[0].profit > 0], [pair for pair in pairs if pair[0].profit <= 0]
    sunk = [pair for pair in pairs if pair[1].lost_at is not None]
    return [
        share("wrong_first", "先往賠", pairs, lambda _trade, course: not course.right), share("straight", "直接走錯", pairs, lambda _trade, course: course.first == "straight"),
        share("turned_wrong", "先往賺，後來變錯", right, lambda _trade, course: course.kind != "right"),
        middle("won_first", "賺錢的單，第一次出方向", won, lambda _trade, course: course.first_at), middle("lost_first", "賠錢的單，第一次出方向", lost, lambda _trade, course: course.first_at),
        share("recovered", "賠了，後來有賺錢", sunk, lambda _trade, course: course.back is not None), middle("took", "賠多久才賺錢", [pair for pair in sunk if pair[1].back is not None], lambda _trade, course: course.took),
        share("had_been_ahead", "賠錢的單，曾經賺過", lost, lambda _trade, course: course.touched)]


def minutes_wire(course: Course) -> dict[str, Any]:
    """What a pair's own minutes are drawn and told with."""
    return {key: getattr(course, key) for key in ("at", "peaks", "states", "first", "first_at", "kind", "lost_at", "back", "took", "wrong_at", "stay", "fell", "settled", "touched", "worst", "best")}


def every(pairs: Pairs, asked: Mapping[str, str]) -> dict[str, Any]:
    """The pairs `asked` leaves (SPLITS, one value of each), and how many each value would leave with the others kept."""
    bands = {trade.id: {key: of(trade, course) for key, _title, _values, of in SPLITS} for trade, course in pairs}
    left = lambda pair, but="": all(key == but or bands[pair[0].id][key] == value for key, value in asked.items())
    splits = []
    for key, title, values, _of in SPLITS:
        counts: dict[str | None, int] = defaultdict(int)
        for pair in pairs:
            if left(pair, key):
                counts[bands[pair[0].id][key]] += 1
        splits.append({"key": key, "title": title, "values": [{"key": value, "label": label, "count": counts[value]} for value, label in values]})
    shown = [pair for pair in pairs if left(pair)]
    return {"asked": dict(asked), "splits": splits, "shares": _shares(pairs), "trades": [{"id": trade.id, **minutes_wire(course)} for trade, course in shown]}


# ---- 出方向, 多久賺錢, 賺賠過程, 進場後走勢, 當時賺賠, 賺回來

def _setting_off(pairs: Pairs) -> dict[str, Any]:
    steps = [step / STEPS_A_MINUTE for step in range(SETTING_OFF * STEPS_A_MINUTE + 1)]
    by_first = {key: [pair for pair in pairs if pair[1].first == key] for key, _label in FIRST}
    gone = lambda found, minute: sum(course.first_at is not None and course.first_at <= minute for _trade, course in found)
    stocks: dict[str, Pairs] = defaultdict(list)
    for pair in pairs:
        stocks[pair[0].code].append(pair)
    return {
        "steps": steps, "gone": {key: [gone(found, minute) for minute in steps] for key, found in by_first.items()},
        "firsts": [{"key": key, "label": label, "middle": _middle(course.first_at for _trade, course in by_first[key]), **_group(by_first[key])} for key, label in FIRST],
        "results": [{"key": key, "label": label, "middle": _middle(course.first_at for _trade, course in found), "right": sum(course.right for _trade, course in found), **_group(found)}
                    for (key, label), found in zip(RESULTS, ([pair for pair in pairs if pair[0].profit > 0], [pair for pair in pairs if pair[0].profit <= 0]))],
        "stocks": [{"code": code, "name": found[0][0].row["name"], "firsts": firsts_of(found), **_group(found)} for code, found in sorted(stocks.items(), key=lambda item: (-len(item[1]), _profit(item[1])))],
    }


def quartiles(values: list[float]) -> tuple[int, int, int]:
    ordered = sorted(values)
    place = lambda share: round((len(ordered) - 1) * share)
    return round(ordered[place(0.25)]), round(median(ordered)), round(ordered[place(0.75)])


def _bands(values_at: Callable[[int], list[float]], minutes: Iterable[int]) -> dict[str, list[int]]:
    low, middle, high = zip(*(quartiles(values_at(minute)) for minute in minutes))
    return {"low": list(low), "middle": list(middle), "high": list(high)}


def _held_at(course: Course, minute: int) -> bool:
    """Whether the pair was still held then: in the minute it is closed it no longer is."""
    return course.end > minute


def _late(pairs: Pairs, minute: int) -> Pairs:
    """Those still held at `minute` without having come to a profit."""
    return [pair for pair in pairs if _held_at(pair[1], minute) and (pair[1].ahead_at is None or pair[1].ahead_at > minute)]


def progress(pairs: Pairs, at: int = AT) -> dict[str, Any]:
    """`at`: the minute whose pairs are named."""
    if not 1 <= at <= SESSION:
        raise ValueError(f"at must be 1..{SESSION}, not {at!r}")
    won, lost = [pair for pair in pairs if pair[0].profit > 0], [pair for pair in pairs if pair[0].profit <= 0]
    in_time = lambda minute: [pair for pair in won if pair[1].ahead_at is not None and pair[1].ahead_at <= minute]
    stood = lambda minute, state: [pair for pair in pairs if _held_at(pair[1], minute) and pair[1].state(minute, pair[0].profit) == state]
    under = lambda minute: [pair for pair in pairs if len(pair[1].losing) >= minute]
    judged, flows = range(1, JUDGED + 1), defaultdict(list)
    for minute in range(SESSION + 1):
        counts = dict.fromkeys(("won_out", "ahead", "between", "losing", "lost_out"), 0)
        for trade, course in pairs:
            held = _held_at(course, minute)
            counts[{AHEAD: "ahead", BETWEEN: "between", LOSING: "losing"}[course.state(minute, trade.profit)] if held else "won_out" if trade.profit > 0 else "lost_out"] += 1
        for key, count in counts.items():
            flows[key].append(count)
        flows["profit"].append(sum(course.net(minute, trade.profit) for trade, course in pairs))
    summed = lambda of, minutes: {"count": [len(of(minute)) for minute in minutes], "wins": [_wins(of(minute)) for minute in minutes], "profit": [_profit(of(minute)) for minute in minutes]}
    again = lambda minute: [pair for pair in under(minute) if pair[1].losing[minute - 1] == "1"]
    settled = lambda found, minute: [pair for pair in found if pair[1].settled <= minute]
    deep, near, early = min(at, LONGEST), min(at, JUDGED), min(at, SETTLING)
    return {
        "count": len(pairs), "at": at, "setting_off": _setting_off(pairs),
        "ahead": {"won": len(won), "middle": _middle(course.ahead_at for _trade, course in won), "in_time": [len(in_time(minute)) for minute in judged], "late": summed(lambda minute: _late(pairs, minute), judged),
                  "chosen": {"at": near, "in_time": _group(in_time(near)), "late": _group(_late(pairs, near))}},
        "flow": {**flows, "chosen": {state: _group([pair for pair in pairs if pair[1].state(at, pair[0].profit) == state]) for state in (AHEAD, BETWEEN, LOSING)}},
        "usual": [{"key": key, "label": label, **_group(found), **_bands(lambda minute, found=found: [course.net(minute, trade.profit) for trade, course in found], range(SESSION + 1))}
                  for (key, label), found in zip(RESULTS, (won, lost)) if found],
        "clock": {"from": OPEN, "held": [sum(course.opened <= minute < course.opened + len(course.clock) for _trade, course in pairs) for minute in range(OPEN, CLOSE + 1)],
                  "profit": [sum(course.by_clock(minute, trade.profit) for trade, course in pairs) for minute in range(OPEN, CLOSE + 1)]},
        "settled": [{"key": key, "label": label, "count": len(found), "by": [len(settled(found, minute)) for minute in range(SETTLING + 1)], "chosen": {"at": early, **_group(settled(found, early))}}
                    for (key, label), found in zip(RESULTS, (won, lost))],
        "stood": {state: {**summed(lambda minute, state=state: stood(minute, state), judged), "chosen": _group(stood(near, state))} for state in (AHEAD, BETWEEN, LOSING)},
        "under": {**summed(under, range(1, LONGEST + 1)), "again": [len(again(minute)) for minute in range(1, LONGEST + 1)], "chosen": {"at": deep, "all": _group(under(deep)), "again": _group(again(deep))}},
    }


# ---- 後續走勢

EXIT = "exit"


def after(core: AccountingCore, pairs: Pairs, tried: Tried, source: str = EXIT, value: int = 0, at: int = AT) -> dict[str, Any]:
    """What holding on would have added at each minute after the pairs were left -- where they really were (`source` exit), or
    where one of daytrade_holding.WAYS would have left them --, apart by how they really ended."""
    if source != EXIT and value not in WAYS.get(source, ()):
        raise ValueError(f"no such way of leaving: {source}={value!r}")
    if not 0 < at <= SESSION:
        raise ValueError(f"at must be 1..{SESSION}, not {at!r}")
    left: list[tuple[Trade, Course, float, float, dict[float, float]]] = []
    for trade, course in pairs:
        hit = None if source == EXIT else tried.held[trade.id].left[source].get(value)
        if source == EXIT or hit:
            when, made = (course.end, trade.profit) if hit is None else (hit.minute - trade.start, hit.made)
            if when < len(course.out) - 1:   # something of the day was left
                left.append((trade, course, when, made, {}))

    def then(item: tuple[Trade, Course, float, float, dict[float, float]], minutes: int) -> float:
        trade, course, when, made, known = item
        price = course.out[min(max(1, ceil(when + minutes)), len(course.out)) - 1]
        if price not in known:
            known[price] = net_at(core, trade, filled(core, trade.code, trade.side, price, tried.slip))
        return known[price] - made if minutes else 0.0

    groups = []
    for key, label in RESULTS:
        found = [item for item in left if (item[0].profit > 0) == (key == "won")]
        if found:
            better = [item for item in found if then(item, at) > 0]
            groups.append({"key": key, "label": label, "count": len(found), "pair_ids": [item[0].id for item in found], **_bands(lambda minutes, found=found: [then(item, minutes) for item in found], range(SESSION + 1)),
                           "better": {"count": len(better), "pair_ids": [item[0].id for item in better]}})
    return {"source": source, "value": value, "at": at, "groups": groups}
