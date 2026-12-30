"""The page 當沖 of one ledger: gathers what service/account/daytrade_review.py computes from -- the ledger's 當沖 pairs, the
traded days' bars, each stock's industry and index, the model's records before an entry."""
from __future__ import annotations

import threading
from collections import OrderedDict, defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from statistics import median
from typing import Any, Callable

from config.market_holidays import tw_is_trading_day
from service.account.daytrade_big import big_losses
from service.account.daytrade_boards import Board, board_of, boards_answer
from service.account.daytrade_course import Course
from service.account.daytrade_holding import Held, Tried, tried_at
from service.account.daytrade_kept import Kept
from service.account.daytrade_markets import RHYTHM, Markets, read_asked
from service.account.daytrade_order import order_answer
from service.account.daytrade_plan import Plan, Simulator
from service.account.daytrade_progress import AT, EXIT, after, every, minutes_wire, progress, read_splits
from service.account.daytrade_review import DEFAULT_STOP, DayPaths, Industry, model_view, moments, review
from service.account.daytrade_rules import RuleBook, rules_answer
from service.account.daytrade_scope import Scope
from service.account.daytrade_stops import SLIPS, Bar, Round, Trade, rounds_by_day
from service.account.daytrade_ticks import DayTicks
from service.account.trade_day_bars import Key, TradeDayBars

MARKET_INDEX = "TAIEX"
# The answers of 當沖 kept at once: going back to a choice made before is at once.
ANSWERS = 6


def _slip(asked: dict[str, str]) -> int:
    """Takes 滑價 out of a request."""
    slip = int(asked.pop("slip", 0))
    if slip not in SLIPS:
        raise ValueError(f"slip must be one of {SLIPS}, not {slip!r}")
    return slip


@dataclass
class _Ready:
    """The ledger's 當沖 pairs with everything read about them, for one state of the ledger and of the held days."""
    pairs: list[dict[str, Any]]
    trades: list[Trade]
    paths: DayPaths
    industries: dict[str, Industry]
    missing: int
    days: dict[str, list[Round]]
    market: dict[str, list[Bar]]
    held: dict[int, Held]
    courses: dict[int, Course]
    markets: Markets
    model_views: dict[int, dict[str, Any]]
    boards: dict[int, Board]
    tried: dict[int, tuple[Tried, Simulator]] = field(default_factory=dict)   # by 滑價, each read when it is first asked for


def model_day(records: list[tuple[str, int, dict[str, float]]]) -> tuple[dict[str, list[dict[str, Any]]], dict[str, dict[str, float]]]:
    """One day's model records -- (code, minute, slot -> probability) -- by code, and what each slot usually said of that
    stock that day."""
    by_code: dict[str, list[dict[str, Any]]] = defaultdict(list)
    said: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for code, minute, slots in records:
        by_code[code].append({"minute": minute, "slots": slots})
        for slot, value in slots.items():
            said[code][slot].append(value)
    return dict(by_code), {code: {slot: median(values) for slot, values in slots.items()} for code, slots in said.items()}


def day_before(day: str) -> str:
    """The trading day before `day`: its close is what `day`'s 漲跌 is counted from."""
    at = date.fromisoformat(day) - timedelta(days=1)
    while not tw_is_trading_day(at):
        at -= timedelta(days=1)
    return at.isoformat()


class DaytradeReview:
    """`industry(code)` is the stock's Industry; `model_records(date, codes)` those stocks' model records of the day (model_day), and
    `model_signature(date)` the state of what they are read from, None without any."""

    def __init__(self, ledger: Any, bars: TradeDayBars, *, industry: Callable[[str], Industry],
                 model_records: Callable[[str, frozenset[str]], list[tuple[str, int, dict[str, float]]]], model_signature: Callable[[str], Any], rules: RuleBook) -> None:
        self._ledger = ledger
        self._bars = bars
        self._industry = industry
        self._model_records = model_records
        self._model_signature = model_signature
        self._kept = Kept(bars)
        self._rules = rules
        self._lock = threading.Lock()
        self._answers: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self._read: tuple[tuple[Any, ...], _Ready] | None = None
        self._days: dict[tuple[str, str], DayTicks] = {}   # (code, date): a day that is over never changes

    def _pairs(self) -> list[dict[str, Any]]:
        return self._ledger.get_realized(None, market="台股", trade_type="當沖")

    @staticmethod
    def _keys(pairs: list[dict[str, Any]], industries: dict[str, Industry]) -> list[Key]:
        keys: set[Key] = set()
        for pair in pairs:
            day, code = pair["realized_date"], pair["code"]
            keys.update({("STK", code, day), ("IDX", MARKET_INDEX, day)})
            if industries[code].index:
                keys.add(("IDX", industries[code].index, day))
        return sorted(keys | {(kind, code, day_before(day)) for kind, code, day in keys})

    def _industries(self, pairs: list[dict[str, Any]]) -> dict[str, Industry]:
        return {code: self._industry(code) for code in {pair["code"] for pair in pairs}}

    def get(self, market: str, asked: dict[str, str] | None = None) -> dict[str, Any]:
        """The review over a Scope at one `stop`, its tries filled at one `slip`; `start` and `end` are the Scope's
        days, `plan` what 調整試算 opens with."""
        scope, rest = Scope.read(asked or {})
        ticks, slip = int(rest.pop("stop", DEFAULT_STOP)), _slip(rest)
        if rest:
            raise ValueError(f"no such choice: {sorted(rest)}")

        def answer_of(ready: _Ready) -> dict[str, Any]:
            key = (scope, ticks, slip)
            if key not in self._answers:
                self._answers[key] = self._review(ready, scope, ticks, slip)
            self._answers.move_to_end(key)
            while len(self._answers) > ANSWERS:
                self._answers.popitem(last=False)
            return self._answers[key]

        return {"market": market, "start": scope.start, "end": scope.end, "plan": Plan().named(), **self._ask(market, answer_of)}

    def _paths(self, keys: list[Key]) -> DayPaths:
        paths = DayPaths()
        for (kind, code, day), bars in self._bars.read(keys).items():
            (paths.stocks if kind == "STK" else paths.indexes)[(day, code)] = bars
        return paths

    def _ticks(self, pairs: list[dict[str, Any]]) -> dict[tuple[str, str], DayTicks]:
        """The traded days that are held print by print, by (date, code)."""
        kind_of, wanted = self._ledger.accounting_core.instrument_kind, {(pair["code"], pair["realized_date"]) for pair in pairs}
        self._days.update(self._kept.days(wanted - self._days.keys(), kind_of))
        return {(day, code): ticks for code, day in wanted if (ticks := self._days.get((code, day)))}

    def _ask(self, market: str, answer_of: Callable[[_Ready], dict[str, Any]]) -> dict[str, Any]:
        """An answer over the pairs and their paths, read once for each state of the ledger."""
        if market != "台股":
            raise ValueError(f"當沖 is 台股 only, not {market!r}")
        state = self._ledger.ledger_state()
        if state["state"] != "CURRENT":
            return {"ok": True, "available": False, "ledger_state": state}
        version = (self._ledger.ledger_revision(), self._bars.version)
        with self._lock:
            if self._read is None or self._read[0] != version:
                self._answers.clear()
                self._read = (version, self._gather())
            answer = answer_of(self._read[1])
        return {"ok": True, "available": True, "ledger_state": state, **answer}

    def _gather(self) -> _Ready:
        pairs = self._pairs()
        industries = self._industries(pairs)
        keys = self._keys(pairs, industries)
        paths, ticks = self._paths(keys), self._ticks(pairs)
        trades = [Trade(pair, paths.stocks.get((pair["realized_date"], pair["code"]), []), ticks.get((pair["realized_date"], pair["code"]))) for pair in pairs]
        market, days = {day: bars for (day, code), bars in paths.indexes.items() if code == MARKET_INDEX}, rounds_by_day(trades)
        core, covered = self._ledger.accounting_core, [trade for trade in trades if trade.covered]
        return _Ready(pairs, trades, paths, industries, len(self._bars.missing(keys)), days, market, self._kept.pairs(core, covered), self._kept.courses(core, covered), Markets(trades, days, market), self._model_views(pairs), self._boards(trades, paths, industries))

    @staticmethod
    def _boards(trades: list[Trade], paths: DayPaths, industries: dict[str, Industry]) -> dict[int, Board]:
        def path(held: dict[tuple[str, str], list[Bar]], day: str, code: str) -> tuple[list[Bar], float | None]:
            before = held.get((day_before(day), code))
            return held.get((day, code), []), before[-1][4] if before else None

        return {trade.id: board_of(trade, {"market": path(paths.indexes, trade.date, MARKET_INDEX), "industry": path(paths.indexes, trade.date, industries[trade.code].index),
                                           "stock": path(paths.stocks, trade.date, trade.code)}) for trade in trades}

    def _tried(self, ready: _Ready, slip: int) -> tuple[Tried, Simulator]:
        if slip not in ready.tried:
            core = self._ledger.accounting_core
            tried = tried_at(core, ready.held, slip)
            ready.tried[slip] = tried, Simulator(core, ready.trades, ready.days, ready.market, tried, ready.markets.traits)
        return ready.tried[slip]

    def _review(self, ready: _Ready, scope: Scope, ticks: int, slip: int) -> dict[str, Any]:
        tried, simulator = self._tried(ready, slip)
        trades, both = scope.of(ready.trades), [trade for trade in ready.trades if scope.in_days(trade.row) and not scope.left_out(trade.row)]
        answer = review(trades, rounds_by_day(both), ready.paths, core=self._ledger.accounting_core, tried=tried, courses=ready.courses, industries=ready.industries, stop=ticks)
        answer["coverage"]["missing_days"] = ready.missing
        stopped = {trade.id for trade in trades if trade.covered and ticks in tried.held[trade.id].left["stop"]}
        groups = ready.markets.groups(scope, stopped, ticks)
        for group in groups:   # what keeping out of a group that lost would have changed
            group["net"] = simulator.net(Plan.read(group["plan"]), trades) if group["plan"] and group["profit"] < 0 else None
        counted = {trade.id for trade in trades}
        return {**answer, "groups": groups, "traits": [trait for trait in ready.markets.answer({}, scope)["traits"] if trait["key"] in (*RHYTHM, "held")],
                "pairs": [trade.row for trade in trades], "others": [trade.row for trade in both if trade.id not in counted],
                "without": [trade.row for trade in ready.trades if scope.left_out(trade.row)]}

    def plan(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """調整試算: the ledger traded again as `asked`: over which days and pairs (Scope), changed how (daytrade_plan.Plan)."""
        scope, changes = Scope.read(asked)
        slip, pair = _slip(changes), tuple(filter(None, changes.pop("pair", "").split(".")))
        plan = Plan.read(changes)
        return self._ask(market, lambda ready: self._tried(ready, slip)[1].answer(plan, scope, pair))

    def boards(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """盤別 (daytrade_boards.py): what the days looked like when the pairs were entered, or by their close (`when`)."""
        scope, rest = Scope.read(asked)
        when = rest.pop("when", "entry")
        return self._ask(market, lambda ready: boards_answer([ready.boards[trade.id] for trade in scope.of(ready.trades)], rest, when))

    def order(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """第幾筆 (daytrade_order.py): over the days of a Scope; what came in what order is told of both sides together."""
        scope, rest = Scope.read(asked)
        if rest or scope.side != "all":
            raise ValueError(f"no such choice: {sorted(rest) or scope.side}")
        return self._ask(market, lambda ready: order_answer(rounds_by_day(scope.of(ready.trades))))

    def _course(self, market: str, scope: Scope, of: Callable[[_Ready, list[tuple[Trade, Course]]], dict[str, Any]]) -> dict[str, Any]:
        return self._ask(market, lambda ready: of(ready, [(trade, ready.courses[trade.id]) for trade in scope.of(ready.trades) if trade.covered]))

    def every(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """每一筆 (daytrade_progress.py): each pair minute by minute, those with every choice of `asked` (SPLITS)."""
        scope, rest = Scope.read(asked)
        splits = read_splits(rest)
        return self._course(market, scope, lambda _ready, pairs: every(pairs, splits))

    def progress(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """出方向, 多久賺錢, 進場後走勢, 當時賺賠, 賺回來 (daytrade_progress.py); `at`: the minute whose pairs are named."""
        scope, rest = Scope.read(asked)
        at = int(rest.pop("at", AT))
        if rest:
            raise ValueError(f"no such choice: {sorted(rest)}")
        return self._course(market, scope, lambda _ready, pairs: progress(pairs, at))

    def after(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """後續走勢 (daytrade_progress.py): held on after the exit, or after one of the ways of leaving (`source` at `value`)."""
        scope, rest = Scope.read(asked)
        slip, source, value, at = _slip(rest), rest.pop("source", EXIT), int(rest.pop("value", 0)), int(rest.pop("at", AT))
        if rest:
            raise ValueError(f"no such choice: {sorted(rest)}")
        return self._course(market, scope, lambda ready, pairs: after(self._ledger.accounting_core, pairs, self._tried(ready, slip)[0], source, value, at))

    def big(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """大賠單 (daytrade_big.py): the `count` holdings that lost most, a stop of `stop` tried on them."""
        scope, rest = Scope.read(asked)
        slip, count, ticks = _slip(rest), int(rest.pop("count", 10)), int(rest.pop("stop", DEFAULT_STOP))
        if rest:
            raise ValueError(f"no such choice: {sorted(rest)}")

        def answer(ready: _Ready) -> dict[str, Any]:
            trades = scope.of(ready.trades)
            return big_losses(trades, rounds_by_day(trades), ready.boards, ready.courses, ready.market, self._tried(ready, slip)[0], count, ticks)
        return self._ask(market, answer)

    def markets(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """進場: the pairs traded on days like `asked` (daytrade_markets.TRAITS), and when they were entered."""
        scope, rest = Scope.read(asked)
        traits = read_asked(rest)
        return self._ask(market, lambda ready: {**ready.markets.answer(traits, scope), **moments(ready.markets.like(traits, scope), ready.paths, ready.industries, ready.model_views)})

    def rules(self, market: str, asked: dict[str, str]) -> dict[str, Any]:
        """我的規則: the set in force and those before it (daytrade_rules.py); `since` counts from another day."""
        since, slip = asked.get("since", ""), _slip(dict(asked))
        return self._ask(market, lambda ready: rules_answer(self._tried(ready, slip)[1], self._rules.sets(), since))

    def keep_rules(self, asked: dict[str, str] | None) -> dict[str, Any]:
        """Keeps `asked` (a Plan) as the rules from now on; None ends the ones in force."""
        self._rules.keep(asked)
        return {"ok": True}

    def _model_views(self, pairs: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
        by_day: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for pair in pairs:
            if pair["entry_minute"] is not None:
                by_day[pair["realized_date"]].append(pair)
        views = {}
        for day, rows in by_day.items():
            records, typical = model_day(self._kept.model(day, frozenset(pair["code"] for pair in rows), self._model_signature(day), self._model_records))
            for pair in rows:
                view = model_view(records.get(pair["code"], []), typical.get(pair["code"], {}), pair["entry_minute"])
                if view is not None:
                    views[pair["id"]] = view
        return views

    def day(self, market: str, date: str, code: str) -> dict[str, Any]:
        """One traded day's minutes, [minute, close] each: the stock, 大盤 and its industry, [] where a path is not held; and
        `trades`, what is told of each pair of that day when it is opened."""
        def answer(ready: _Ready) -> dict[str, Any]:
            trades = [trade for trade in ready.trades if (trade.date, trade.code) == (date, code)]
            if not trades:
                raise ValueError(f"no 當沖 of {code!r} on {date!r}")
            closes = lambda bars: [[bar[0], bar[4]] for bar in bars]
            return {"stock": closes(ready.paths.stocks.get((date, code), [])), "market": closes(ready.paths.indexes.get((date, MARKET_INDEX), [])),
                    "industry": closes(ready.paths.indexes.get((date, ready.industries[code].index), [])), "trades": [self._told(ready, trade) for trade in trades]}

        return {"date": date, "code": code, **self._ask(market, answer)}

    def _told(self, ready: _Ready, trade: Trade) -> dict[str, Any]:
        """`course`: the pair minute by minute, None where its day is not held; `origin`: what its minutes were read from,
        `prints` None where that is only 1-minute bars."""
        source, stored = (self._bars.origin(trade.code, trade.date, bool(trade.span)) or ("", "")) if trade.covered else ("", "")
        return {"id": trade.id, "moved": ready.boards[trade.id].moved["entry"], "industry": ready.industries[trade.code].name,
                "course": minutes_wire(ready.courses[trade.id]) if trade.covered else None,
                "origin": {"source": source, "stored_at": stored, "prints": trade.span[1] - trade.span[0] + 1 if trade.span else None} if source else None}

    def fill(self) -> dict[str, Any]:
        """補齊走勢: brings in every closed traded day still missing."""
        pairs = self._pairs()
        return {"ok": True, **self._bars.start(self._keys(pairs, self._industries(pairs)))}

    def fill_status(self) -> dict[str, Any]:
        return {"ok": True, **self._bars.status()}
