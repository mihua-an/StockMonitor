"""當沖's comparisons and trends: two sides of a habit beside each other -- how long losses and wins were held, how large
the next entry was after either -- and each figure over time. They are figures with the number of trades behind them; what
they mean is the reader's. Part of service/account/daytrade_review.py, which gives it the trades.
"""
from __future__ import annotations

from collections import defaultdict
from statistics import fmean as mean, median
from typing import TYPE_CHECKING, Any, Callable, Sequence

if TYPE_CHECKING:
    from service.account.daytrade_review import Round, Trade

# A span of time shows a figure only of this many trades.
SHOWN_COUNT = 5
LONG_HOLD_MINUTES = 60
MANY_ROUNDS = 3
# A loss past this share of the money put in is a 大賠.
BIG_LOSS = 0.02
# The part of the losses looked at as the largest ones.
WORST_SHARE = 0.1
PERIODS = 4
# A point of a trend is the figure over this many trades up to that day.
TREND_COUNT = 30


def _roi(trade: Trade) -> float:
    return trade.profit / float(trade.row["invested_amount"])


def _amount(item: Round) -> float:
    return sum(float(trade.row["invested_amount"]) for trade in item.trades)


def _safe(stat: Callable[[Sequence[float]], float], values: Sequence[float]) -> float | None:
    return stat(values) if values else None


def _relation(key: str, title: str, figures: list[tuple[str, Any, str, int]], trades: list[Trade], picked: str) -> dict[str, Any]:
    """`figures`: (label, value, how it reads: minutes / percent / rate / times / money, how many it is of). `picked` names `trades`."""
    return {"key": key, "title": title, "figures": [{"label": label, "value": value, "kind": kind, "count": count} for label, value, kind, count in figures],
            "label": picked, "pair_ids": [trade.id for trade in trades]}


def _steps(days: dict[str, list[Round]]) -> list[tuple[Round, Round]]:
    """Each round with the one of its day entered next, after it was closed."""
    return [(previous, current) for rounds in days.values() for previous, current in zip(rounds, rounds[1:])
            if previous.profit and current.opened >= previous.closed]


def _growth(previous: Round, current: Round) -> float:
    return _amount(current) / _amount(previous)


def _wait(previous: Round, current: Round) -> float:
    return current.opened - previous.closed


def following(days: dict[str, list[Round]]) -> list[dict[str, Any]]:
    """What was done next after a win and after a loss: how long it took and how much larger it was."""
    return [{"won": previous.profit > 0, "date": current.trades[0].date, "wait": _wait(previous, current), "growth": _growth(previous, current),
             "previous": round(previous.profit), **current.wire()} for previous, current in _steps(days)]


def relations(trades: list[Trade], days: dict[str, list[Round]], *, held_past_stop: Callable[[Trade], bool],
              against_market: Callable[[Trade], bool | None]) -> list[dict[str, Any]]:
    timed = [trade for trade in trades if trade.timed]
    wins, losses = [t for t in timed if t.profit > 0], [t for t in timed if t.profit < 0]
    hold = lambda rows: _safe(median, [trade.closed - trade.opened for trade in rows])
    made = lambda rows: _safe(mean, [_roi(trade) for trade in rows])

    judged = [trade for trade in losses if trade.covered]
    held = [trade for trade in judged if held_past_stop(trade)]
    share = len(held) / len(judged) if judged else None

    short, long = [t for t in timed if t.closed - t.opened < LONG_HOLD_MINUTES], [t for t in timed if t.closed - t.opened >= LONG_HOLD_MINUTES]
    ordered = sorted((t for t in trades if t.profit < 0), key=lambda trade: trade.profit)
    worst = ordered[:max(1, round(len(ordered) * WORST_SHARE))] if ordered else []
    part = sum(t.profit for t in worst) / sum(t.profit for t in ordered) if ordered else None

    steps = _steps(days)
    lost, won = [step for step in steps if step[0].profit < 0], [step for step in steps if step[0].profit > 0]
    grown = lambda rows: _safe(median, [_growth(*row) for row in rows])
    waited = lambda rows: _safe(median, [_wait(*row) for row in rows])
    members = lambda rows: [trade for _previous, current in rows for trade in current.trades]

    many, few = [r for r in days.values() if len(r) >= MANY_ROUNDS], [r for r in days.values() if len(r) < MANY_ROUNDS]
    of_days = lambda chosen: _safe(mean, [sum(item.profit for item in rounds) / sum(_amount(item) for item in rounds) for rounds in chosen])
    in_days = lambda chosen: [trade for rounds in chosen for item in rounds for trade in item.trades]

    middle = median([float(t.row["invested_amount"]) for t in trades]) if trades else 0
    large, small = [t for t in trades if float(t.row["invested_amount"]) > middle], [t for t in trades if float(t.row["invested_amount"]) <= middle]
    sided = [(trade, against_market(trade)) for trade in timed]
    against, along = [t for t, side in sided if side], [t for t, side in sided if side is False]
    return [
        _relation("stop", "賠錢的單碰到停損之後", [("還抱著", share, "percent", len(held)), ("沒碰到或有守", None if share is None else 1 - share, "percent", len(judged) - len(held))], held, "碰到停損還抱著"),
        _relation("hold", "賺錢和賠錢的單抱多久", [("賺錢抱", hold(wins), "minutes", len(wins)), ("賠錢抱", hold(losses), "minutes", len(losses))],
                  [trade for trade in losses if wins and trade.closed - trade.opened > hold(wins)], "抱得比一般賺錢單久的賠錢交易"),
        _relation("long", "抱得久和抱得短的報酬率", [("1 小時以上", made(long), "rate", len(long)), ("1 小時內", made(short), "rate", len(short))], long, "抱超過 1 小時"),
        _relation("worst", "賠最多的十分之一", [("佔全部虧損", part, "percent", len(worst)), ("沒有這幾筆的總損益", round(sum(t.profit for t in trades) - sum(t.profit for t in worst)), "money", len(trades) - len(worst))],
                  worst, "賠最多的十分之一"),
        _relation("resize", "下一次投入是前一次的幾倍", [("賺錢後", grown(won), "times", len(won)), ("賠錢後", grown(lost), "times", len(lost))],
                  members([pair for pair in lost if _amount(pair[1]) > _amount(pair[0])]), "賠錢後加大的下一次"),
        _relation("rush", "隔多久再進場", [("賺錢後", waited(won), "minutes", len(won)), ("賠錢後", waited(lost), "minutes", len(lost))], members(lost), "賠錢後的下一次"),
        _relation("many", "一天做幾次的報酬率", [(f"{MANY_ROUNDS} 次以上", of_days(many), "rate", len(in_days(many))), (f"不到 {MANY_ROUNDS} 次", of_days(few), "rate", len(in_days(few)))], in_days(many), f"一天做 {MANY_ROUNDS} 次以上的日子"),
        _relation("size", "金額大小的報酬率", [("金額較大的一半", made(large), "rate", len(large)), ("金額較小的一半", made(small), "rate", len(small))], large, "金額較大的一半"),
        _relation("against", "順著和逆著大盤的報酬率", [("順著大盤", made(along), "rate", len(along)), ("逆著大盤", made(against), "rate", len(against))], against, "逆著大盤進場"),
    ]


def _periods(trades: list[Trade]) -> list[list[Trade]]:
    """The trades in PERIODS spans of time of about as many trades each; a day is never split."""
    by_day: dict[str, list[Trade]] = defaultdict(list)
    for trade in trades:
        by_day[trade.date].append(trade)
    spans: list[list[Trade]] = [[] for _ in range(PERIODS)]
    placed = 0
    for day in sorted(by_day):
        spans[min(PERIODS - 1, placed * PERIODS // len(trades))].extend(by_day[day])
        placed += len(by_day[day])
    return [span for span in spans if span]


def _trend(counted: list[Trade], value_of: Callable[[Trade], float], stat: Callable[[Sequence[float]], float]) -> list[dict[str, Any]]:
    """The figure as it stood at the end of each day, over the TREND_COUNT trades up to it."""
    ordered = sorted(counted, key=lambda trade: trade.date)
    values = [value_of(trade) for trade in ordered]
    return [{"date": trade.date, "value": stat(values[at + 1 - TREND_COUNT:at + 1])} for at, trade in enumerate(ordered)
            if at + 1 >= TREND_COUNT and (at + 1 == len(ordered) or ordered[at + 1].date != trade.date)]


def progress(trades: list[Trade], *, ticks: int, held_past_stop: Callable[[Trade], bool]) -> dict[str, Any]:
    """Each figure over time: in every span, and as a line."""
    lossy = lambda rows: [t for t in rows if t.profit < 0]
    held_value = lambda t: float(held_past_stop(t))
    # key, title, how it reads, the value of a trade, which trades count, the statistic
    metrics: list[tuple[str, str, str, Callable[[Trade], float], Callable[[list[Trade]], list[Trade]], Callable[[Sequence[float]], float]]] = [
        ("held", f"賠錢時，碰到 {ticks} Tick 停損還抱著", "percent", held_value, lambda rows: [t for t in lossy(rows) if t.covered], mean),
        ("loss_hold", "賠錢的單抱多久", "minutes", lambda t: t.closed - t.opened, lambda rows: [t for t in lossy(rows) if t.timed], median),
        ("loss_size", "賠錢時平均賠多少", "percent", lambda t: -_roi(t), lossy, mean),
        ("big_loss", f"大賠（超過 {BIG_LOSS:.0%}）的比例", "percent", lambda t: float(_roi(t) < -BIG_LOSS), lambda rows: rows, mean),
        ("worst", "最慘一筆賠多少", "percent", lambda t: -_roi(t), lossy, max),
        ("win_rate", "勝率", "percent", lambda t: float(t.profit > 0), lambda rows: rows, mean),
        ("win_size", "賺錢時平均賺多少", "percent", _roi, lambda rows: [t for t in rows if t.profit > 0], mean),
        ("result", "平均每筆報酬率", "rate", _roi, lambda rows: rows, mean),
    ]
    spans = _periods(trades)
    rows = []
    for key, label, kind, value_of, counted, stat in metrics:
        of = lambda chosen: [value_of(t) for t in counted(chosen)]
        rows.append({"key": key, "label": label, "kind": kind, "values": [stat(of(span)) if len(of(span)) >= SHOWN_COUNT else None for span in spans],
                     "trend": _trend(counted(trades), value_of, stat)})
    return {"periods": [{"start": min(t.date for t in span), "end": max(t.date for t in span), "count": len(span),
                         "profit": round(sum(t.profit for t in span)), "pair_ids": [t.id for t in span]} for span in spans],
            "metrics": rows}
