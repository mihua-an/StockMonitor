"""當沖: why the 當沖 of the ledger won or lost, computed here and only here (the page formats it).

Pure: it is given the ledger's 當沖 pairs, each traded day's 1-minute bars (trade_day_bars.py), the market's and the
industry's bars of the same days, and what the model said before an entry. Nothing is read or fetched here.

A pair's path through its day and what a stop would have made of it are daytrade_stops.py's.

Two units: a pair (筆) is the ledger's own; a round (次) is every pair of one stock and side whose holdings overlap, so
adding to a position and closing it in parts is one decision, not several.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal
from statistics import median
from typing import Any, Callable, Iterable, Mapping

from config.market_holidays import tw_is_trading_day
from service.account.accounting_core import AccountingCore
from service.account.daytrade_course import Course
from service.account.daytrade_entries import entries, moved_before
from service.account.daytrade_habits import following, progress, relations
from service.account.daytrade_holding import Tried, holding
from service.account.daytrade_squeeze import squeeze
from service.account.daytrade_path import held_past, hits_of, moved_by, range_after
from service.account.daytrade_stops import DEFAULT_STOP, STOP_CHOICES, Bar, Round, Trade, cumulative, filled, stop_price, stop_results
from service.account.daytrade_swings import swings
from service.account.trade_metrics import ENTRY_TIME_BANDS, entry_band, metric_summary, trade_weekday

# An index that moved less than this over a holding went neither with it nor against it.
INDEX_FLAT = 0.0005
# The day's and the pre-entry's 盤勢: beyond this from the open is a rise or a fall.
REGIME_MOVE = 0.005
STOCK_RUN = 0.01
# A stock is called 不擅長 only after this many pairs of it.
STOCK_PAIRS = 5
# A model record speaks for an entry when it was written in the minutes just before it.
MODEL_MINUTES = 5
MODEL_RECORDS = 5

WEEKDAYS = ("週一", "週二", "週三", "週四", "週五")


@dataclass
class DayPaths:
    """What the days moved like: (date, code) -> bars, for the stocks and for the indexes."""
    stocks: dict[tuple[str, str], list[Bar]] = field(default_factory=dict)
    indexes: dict[tuple[str, str], list[Bar]] = field(default_factory=dict)


@dataclass(frozen=True)
class Industry:
    name: str = ""
    index: str = ""


def _moved(bars: list[Bar], start: int, end: int) -> float | None:
    """How far an index went from the end of minute `start` to the end of minute `end` (its last bar by then)."""
    first = next((bar[4] for bar in reversed(bars) if bar[0] <= start), None)
    last = next((bar[4] for bar in reversed(bars) if bar[0] <= end), None)
    return None if not first or last is None else last / first - 1


def settlement_day(year: int, month: int) -> date:
    """The month's 台指期 settlement: its third Wednesday, or the next trading day when that one is closed."""
    first = date(year, month, 1)
    day = first + timedelta(days=(2 - first.weekday()) % 7 + 14)
    while not tw_is_trading_day(day):
        day += timedelta(days=1)
    return day


def settlement_label(day: date) -> str:
    """Where a trading day stands to the month's settlement."""
    settle = settlement_day(day.year, day.month)
    if day == settle:
        return "結算日"
    step, low, high = (1, day, settle) if day < settle else (-1, settle, day)
    away = sum(tw_is_trading_day(low + timedelta(days=offset)) for offset in range((high - low).days))
    if away <= 2:
        return "結算前 2 天" if step > 0 else "結算後 2 天"
    return "其他日子"


# ---- the parts of the answer


def _sum(trades: Iterable[Trade]) -> int:
    return round(sum(trade.profit for trade in trades))


def _group(key: str, label: str, trades: list[Trade], **extra: Any) -> dict[str, Any]:
    return {"key": key, "label": label, "count": len(trades), "profit": _sum(trades), "pair_ids": [trade.id for trade in trades], **extra}


def _band(label: str, trades: list[Trade]) -> dict[str, Any]:
    stats = metric_summary((Decimal(str(trade.profit)), trade.row["direction"], Decimal(str(trade.row["invested_amount"]))) for trade in trades)
    number = lambda value: None if value is None else float(value)
    return {"label": label, "total_count": len(trades), "day_count": len({trade.date for trade in trades}), "total_profit": _sum(trades),
            "win_rate": number(stats["win_rate"]), "expectancy": number(stats["expectancy"]), "avg_win": number(stats["avg_win"]),
            "avg_loss": number(stats["avg_loss"]), "pair_ids": [trade.id for trade in trades]}


def discipline_of(core: AccountingCore, trade: Trade, ticks: int, slip: int) -> str:
    """How a losing pair lost against a stop of `ticks`: `inside` it never reached it, `held` it stayed on past it
    (daytrade_stops.held_past), `kept` it reached it and was let go."""
    if held_past(core, trade, ticks, slip):
        return "held"
    if ticks not in hits_of(core, trade).stop:
        # Reached only inside the exit minute: the loss is past the stop, and it was cut at once.
        beyond = (trade.exit_price - stop_price(core, trade, ticks)) * trade.side < 0
        return "kept" if beyond else "inside"
    return "kept"


DISCIPLINE = (("held", "碰到停損還抱著"), ("kept", "碰到停損，有守"), ("inside", "沒碰到停損就出場"))
MARKET = (("all", "大盤和產業都反向"), ("part", "其中一個反向"), ("stock", "只有這檔股票反向"), ("unknown", "沒有大盤走勢"))
OUTCOME = (("wrong", "收盤時方向還是錯"), ("right", "收盤時方向是對的"))


def market_of(trade: Trade, paths: DayPaths, industry: Industry) -> str:
    """Whether the market moved against the pair while it was held."""
    against = []
    for index in ("TAIEX", industry.index):
        bars = paths.indexes.get((trade.date, index)) if index else None
        moved = _moved(bars, trade.entry, trade.exit) if bars else None
        if moved is not None:
            against.append(moved * trade.side < -INDEX_FLAT)
    if not against or not paths.indexes.get((trade.date, "TAIEX")):
        return "unknown"
    return "all" if all(against) else "part" if any(against) else "stock"


def _by_stock(trades: list[Trade]) -> list[dict[str, Any]]:
    """The stocks of `trades`, the one that lost most first."""
    stocks: dict[str, list[Trade]] = defaultdict(list)
    for trade in trades:
        stocks[trade.code].append(trade)
    return sorted(({"code": code, "name": rows[0].row["name"], "count": len(rows), "profit": _sum(rows), "pair_ids": [trade.id for trade in rows]}
                   for code, rows in stocks.items()), key=lambda item: item["profit"])


def _outcome_of(trade: Trade) -> str:
    return "right" if (trade.bars[-1][4] - trade.entry_price) * trade.side > 0 else "wrong"


def _why(core: AccountingCore, trade: Trade, paths: DayPaths, industry: Industry, ticks: int, slip: int) -> dict[str, Any]:
    """One losing pair: the reason it falls under each way, and the facts that put it there."""
    hit = hits_of(core, trade).stop.get(ticks)
    moved = lambda index: _moved(bars, trade.entry, trade.exit) if index and (bars := paths.indexes.get((trade.date, index))) else None
    return {"id": trade.id, "market": market_of(trade, paths, industry), "outcome": _outcome_of(trade), "discipline": discipline_of(core, trade, ticks, slip),
            "stop_price": stop_price(core, trade, ticks), "stop_minute": hit[0] if hit else None, "stop_fill": filled(core, trade.code, trade.side, hit[1], slip) if hit else None,
            "held_past": trade.over - hit[0] if hit else None, "by_print": bool(trade.span),
            "market_moved": moved("TAIEX"), "industry": industry.name, "industry_moved": moved(industry.index), "close": trade.bars[-1][4]}


def _losses(core: AccountingCore, trades: list[Trade], paths: DayPaths, industries: Mapping[str, Industry], ticks: int, slip: int) -> dict[str, Any]:
    losing = [trade for trade in trades if trade.profit < 0]
    covered = [trade for trade in losing if trade.covered]
    by_stock: dict[str, list[Trade]] = defaultdict(list)
    for trade in trades:
        by_stock[trade.code].append(trade)
    weak = {code for code, rows in by_stock.items() if len(rows) >= STOCK_PAIRS and _sum(rows) < 0}

    def split(names: tuple[tuple[str, str], ...], of: Callable[[Trade], str]) -> list[dict[str, Any]]:
        parts: dict[str, list[Trade]] = defaultdict(list)
        for trade in covered:
            parts[of(trade)].append(trade)
        return [_group(key, label, parts[key], stocks=_by_stock(parts[key])) for key, label in names if parts[key] or key != "unknown"]

    return {
        "count": len(losing), "covered": len(covered), "profit": _sum(losing),
        "discipline": split(DISCIPLINE, lambda trade: discipline_of(core, trade, ticks, slip)),
        "market": split(MARKET, lambda trade: market_of(trade, paths, industries.get(trade.code, Industry()))),
        "outcome": split(OUTCOME, _outcome_of),
        "stocks": [{**item, "all_count": len(by_stock[item["code"]]), "all_profit": _sum(by_stock[item["code"]]), "weak": item["code"] in weak} for item in _by_stock(losing)],
        "trades": [_why(core, trade, paths, industries.get(trade.code, Industry()), ticks, slip) for trade in covered],
    }


def _behaviours(trades: list[Trade], days: dict[str, list[Round]]) -> dict[str, Any]:
    turned: dict[tuple[bool, bool], list[tuple[Round, Round]]] = defaultdict(list)
    for rounds in days.values():
        for current in rounds:
            stock = [other for other in rounds if other.trades[0].code == current.trades[0].code and other is not current and other.closed <= current.opened]
            previous = max(stock, key=lambda other: (other.closed, other.opened), default=None)
            if previous is None or previous.profit >= 0 or previous.trades[0].short == current.trades[0].short:
                continue
            turned[(previous.trades[0].short, current.profit > 0)].append((previous, current))

    def pairs_of(key: str, label: str, found: list[tuple[Round, Round]]) -> dict[str, Any]:
        members = {id(item): item for pair in found for item in pair}.values()
        return {"key": key, "label": label, "count": len(found), "profit": round(sum(item.profit for item in members)),
                "second_profit": round(sum(second.profit for _first, second in found)),
                "pair_ids": [pair_id for item in members for pair_id in item.ids]}

    covered = [trade for trade in trades if trade.covered]
    kept, left, left_amount, close_amount = [], [], {True: 0.0, False: 0.0}, 0.0
    for trade in covered:
        after = range_after(trade, trade.over)
        if trade.profit <= 0 or not after.when:
            continue
        _worst, best = after.furthest(trade.side, 0, len(after.when))
        more = max(0.0, (best - trade.exit_price) * trade.side * trade.qty)
        close_amount += (trade.bars[-1][4] - trade.exit_price) * trade.side * trade.qty
        enough = trade.profit > more
        (kept if enough else left).append(trade)
        left_amount[enough] += more
    return {
        "covered": len(covered),
        "reversals": [
            pairs_of("turn_win", "做錯方向，反手後賺錢", turned[(False, True)] + turned[(True, True)]),
            pairs_of("squeezed_long", "先做多賠，反手做空也賠", turned[(False, False)]),
            pairs_of("squeezed_short", "先做空賠，反手做多也賠", turned[(True, False)]),
        ],
        "exits": [
            _group("kept_more", "賺到的比後面少賺的多", kept, missed=round(left_amount[True])),
            _group("left_more", "後面少賺的比賺到的多", left, missed=round(left_amount[False])),
        ],
        "to_close": round(close_amount),
    }


COUNT_BANDS = (("1 次", 1, 1), ("2 次", 2, 2), ("3 次", 3, 3), ("4 次以上", 4, None))
LOT_BANDS = (("2 張以下", 0, 2), ("3～5 張", 2, 5), ("6～10 張", 5, 10), ("超過 10 張", 10, None))


def _activity(days: dict[str, list[Round]]) -> dict[str, Any]:
    """How often and how much a day traded, against what the day made."""
    facts = [(len(rounds), sum(item.lots for item in rounds), rounds) for rounds in days.values()]

    def rows(bands: tuple, inside: Callable[[int, float, float, float | None], bool]) -> list[dict[str, Any]]:
        out = []
        for label, low, high in bands:
            chosen = [rounds for count, lots, rounds in facts if inside(count, lots, low, high)]
            profits = [sum(item.profit for item in rounds) for rounds in chosen]
            out.append({"label": label, "day_count": len(chosen), "total_profit": round(sum(profits)),
                        "win_rate": sum(value > 0 for value in profits) / len(profits) if profits else None,
                        "expectancy": sum(profits) / len(profits) if profits else None,
                        "pair_ids": [pair_id for rounds in chosen for item in rounds for pair_id in item.ids]})
        return out

    total = len(facts) or 1
    return {
        "days": len(facts), "avg_count": sum(count for count, _lots, _rounds in facts) / total, "max_count": max((f[0] for f in facts), default=0),
        "avg_lots": sum(lots for _count, lots, _rounds in facts) / total, "max_lots": max((f[1] for f in facts), default=0),
        "by_count": rows(COUNT_BANDS, lambda count, _lots, low, high: count >= low and (high is None or count <= high)),
        "by_lots": rows(LOT_BANDS, lambda _count, lots, low, high: lots > low and (high is None or lots <= high)),
    }


def _busy_days(core: AccountingCore, days: dict[str, list[Round]], ticks: int, slip: int) -> list[dict[str, Any]]:
    """The days with more than one round, newest first: what was done in order, and what the day's losses came from."""
    out = []
    for day, rounds in sorted(days.items(), reverse=True):
        if len(rounds) < 2:
            continue
        lost: dict[str, float] = defaultdict(float)
        for item in rounds:
            for trade in item.trades:
                if trade.profit < 0:
                    lost[discipline_of(core, trade, ticks, slip) if trade.covered else "unknown"] += trade.profit
        out.append({"date": day, "rounds": [item.wire() for item in rounds], "lots": sum(item.lots for item in rounds),
                    "profit": round(sum(item.profit for item in rounds)), "reason": min(lost, key=lambda key: lost[key]) if lost else "",
                    "reason_profit": round(min(lost.values())) if lost else 0,
                    "pair_ids": [pair_id for item in rounds for pair_id in item.ids]})
    return out


def _move_label(moved: float | None, limit: float, up: str, down: str, flat: str) -> str | None:
    if moved is None:
        return None
    return up if moved > limit else down if moved < -limit else flat


def _divisions(trades: list[Trade], paths: DayPaths, industries: Mapping[str, Industry]) -> dict[str, list[dict[str, Any]]]:
    taiex = lambda trade: paths.indexes.get((trade.date, "TAIEX")) or []
    day_of = lambda trade: date.fromisoformat(trade.date)
    with_side = lambda trade, moved, limit, along, against, flat: _move_label(None if moved is None else moved * trade.side, limit, along, against, flat)
    dimensions: dict[str, tuple[Callable[[Trade], str | None], tuple[str, ...] | None]] = {
        "settlement": (lambda trade: settlement_label(day_of(trade)), ("結算前 2 天", "結算日", "結算後 2 天", "其他日子")),
        "industry": (lambda trade: industries.get(trade.code, Industry()).name or "沒有產業", None),
        "stock": (lambda trade: trade.code, None),
        "market_entry": (lambda trade: with_side(trade, moved_before(taiex(trade), trade.entry), REGIME_MOVE / 2, "順著大盤", "逆著大盤", "大盤沒方向"),
                         ("順著大盤", "大盤沒方向", "逆著大盤")),
        "stock_entry": (lambda trade: with_side(trade, moved_by(trade), STOCK_RUN, "順著漲跌追進", "逆著漲跌接", "還沒走遠"),
                        ("順著漲跌追進", "還沒走遠", "逆著漲跌接")),
    }
    names = {trade.code: trade.row["name"] for trade in trades}
    out = {}
    for key, (label_of, order) in dimensions.items():
        groups: dict[str, list[Trade]] = defaultdict(list)
        for trade in trades:
            label = label_of(trade) if trade.timed else None
            if label is not None:
                groups[label].append(trade)
        labels = [label for label in order if label in groups] if order else sorted(groups, key=lambda label: _sum(groups[label]))
        out[key] = [{**_band(label, groups[label]), **({"code": label, "name": names[label]} if key == "stock" else {})} for label in labels]
    return out


def _grid(trades: list[Trade]) -> dict[str, Any]:
    """Each weekday against each entry time: what its trades made."""
    cells: dict[tuple[int, str], list[Trade]] = defaultdict(list)
    for trade in trades:
        day = trade_weekday(date.fromisoformat(trade.date))
        if trade.timed and day:
            cells[(day, entry_band(trade.entry))].append(trade)
    bands = [band[0] for band in ENTRY_TIME_BANDS if any(label == band[0] for _day, label in cells)]
    return {"columns": bands, "rows": [{"label": name, "cells": [
        {"profit": _sum(chosen), "count": len(chosen), "wins": sum(trade.profit > 0 for trade in chosen), "pair_ids": [trade.id for trade in chosen]}
        if (chosen := cells.get((day, band))) else None for band in bands]} for day, name in enumerate(WEEKDAYS, 1)]}


def model_view(records: list[dict[str, Any]], typical: dict[str, float], entry: int) -> dict[str, Any] | None:
    """What the model said just before `entry`, from the last record of the stock in the MODEL_MINUTES before it. The up
    and the down slots look for moves of different size, so each is measured against what that slot usually said of
    the stock that day (`typical`); the side further above its usual is the way the model leaned."""
    near = [record for record in records if entry - MODEL_MINUTES <= record["minute"] < entry]
    # Too few records say nothing of what is usual.
    if not near or len(records) < MODEL_RECORDS:
        return None
    record = max(near, key=lambda item: item["minute"])
    ratio: dict[str, list[float]] = {"up": [], "down": []}
    for slot, value in record["slots"].items():
        side = slot.rsplit("_", 1)[-1]
        if side in ratio and typical.get(slot):
            ratio[side].append(value / typical[slot])
    if not ratio["up"] or not ratio["down"]:
        return None
    up, down = median(ratio["up"]), median(ratio["down"])
    return {"minute": record["minute"], "up": up, "down": down, "lean": "up" if up > down else "down"}


def _model(trades: list[Trade], views: Mapping[int, dict[str, Any]]) -> dict[str, Any]:
    seen = [trade for trade in trades if trade.id in views]
    same = [trade for trade in seen if (views[trade.id]["lean"] == "up") == (trade.side > 0)]
    other = [trade for trade in seen if trade not in same]
    wins = lambda rows: sum(trade.profit > 0 for trade in rows)
    return {"covered": len(seen), "groups": [_group("model_same", "和模型同方向", same, wins=wins(same)),
                                               _group("model_other", "和模型反方向", other, wins=wins(other))]}


def moments(trades: list[Trade], paths: DayPaths, industries: Mapping[str, Industry], model_views: Mapping[int, dict[str, Any]]) -> dict[str, Any]:
    """When `trades` were entered and what came after: the part of 進場 that is not a trait of daytrade_markets.py."""
    return {"entries": entries(trades, lambda day: paths.indexes.get((day, "TAIEX")) or []), "divisions": _divisions(trades, paths, industries),
            "grid": _grid(trades), "model": _model(trades, model_views)}


def review(trades: list[Trade], days: dict[str, list[Round]], paths: DayPaths, *, core: AccountingCore, tried: Tried, courses: Mapping[int, Course],
           industries: Mapping[str, Industry], stop: int = DEFAULT_STOP) -> dict[str, Any]:
    """`trades`: the 台股 當沖 pairs counted; `days`: the rounds of their days, both sides of them -- one side alone says
    nothing of what was done in what order; `tried`, `courses`: of every covered pair."""
    held, slip = tried.held, tried.slip
    if stop not in STOP_CHOICES:
        raise ValueError(f"stop must be {STOP_CHOICES[0]}..{STOP_CHOICES[-1]} ticks, not {stop!r}")
    covered = [trade for trade in trades if trade.covered]
    market = lambda day: paths.indexes.get((day, "TAIEX")) or []
    held_past_stop = lambda trade: held_past(core, trade, stop, slip)

    def against_market(trade: Trade) -> bool | None:
        moved = moved_before(market(trade.date), trade.entry)
        return None if moved is None or abs(moved) <= REGIME_MOVE / 2 else moved * trade.side < 0

    stop_dates = sorted({trade.date for trade in covered})
    return {
        "relations": relations(trades, days, held_past_stop=held_past_stop, against_market=against_market),
        "progress": progress(trades, ticks=stop, held_past_stop=held_past_stop),
        "coverage": {"pairs": len(trades), "covered": len(covered), "by_print": sum(bool(trade.span) for trade in covered)},
        "total": {"profit": _sum(trades), "wins": sum(trade.profit > 0 for trade in trades), "days": len({trade.date for trade in trades})},
        "stop": {"ticks": stop, "actual": _sum(covered), "actual_win_rate": sum(trade.profit > 0 for trade in covered) / len(covered) if covered else None,
                 "dates": stop_dates, "curve": cumulative(stop_dates, [(trade.date, trade.profit) for trade in covered]),
                 "rows": stop_results(covered, tried.stopped_at, tried.turned_at)},
        "losses": _losses(core, trades, paths, industries, stop, slip),
        "behaviours": _behaviours(trades, days),
        "activity": _activity(days),
        "busy_days": _busy_days(core, days, stop, slip),
        "after": following(days),
        "holding": holding(trades, held, tried.on, courses),
        "swings": swings(core, trades, held, tried.on),
        "squeeze": squeeze(core, trades, stop, held, market, slip),
    }
