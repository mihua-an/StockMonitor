"""What 當沖 worked out of days that are over, kept in the traded days' store: the states of a day's prints, how a pair could
have been left, what the model said. Each is a pure function of what does not change any more, and working all of it out
takes longer than a page may; a pair is worked out once, and again only when what it is made of changed.

A value is kept with a digest of everything it was made of -- its inputs and the source of the modules that make it -- and one
whose digest is another is not read.
"""
from __future__ import annotations

import hashlib
import json
import zlib
from array import array
from functools import lru_cache
from pathlib import Path
from types import ModuleType
from typing import Any, Callable, Iterable

from service.account import accounting_core, daytrade_course, daytrade_holding, daytrade_path, daytrade_stops, daytrade_ticks
from service.account.accounting_core import AccountingCore
from service.account.daytrade_course import Course, course_of
from service.account.daytrade_holding import Held, Left, read_held
from service.account.daytrade_path import Hits, hits_of
from service.account.daytrade_stops import Trade
from service.account.daytrade_ticks import SESSION, DayTicks
from service.account.trade_day_bars import TradeDayBars
from service.market.semantics import twse_price_policy

DAY, PAIR, COURSE, MODEL = "day", "pair", "course", "model"
MADE_BY = {DAY: (daytrade_ticks, twse_price_policy), PAIR: (daytrade_ticks, twse_price_policy, accounting_core, daytrade_stops, daytrade_path, daytrade_course, daytrade_holding),
           COURSE: (daytrade_ticks, twse_price_policy, accounting_core, daytrade_stops, daytrade_path, daytrade_course), MODEL: ()}
MILLIS, PRICES = 1000, 10_000   # what a day's columns are whole numbers of


@lru_cache(maxsize=None)
def _source(module: ModuleType) -> bytes:
    return hashlib.sha256(Path(str(module.__file__)).read_bytes()).digest()


def _digest(kind: str, made_of: Any) -> str:
    # The session's hours come from config/trading_sessions.json, not from a module's source.
    whole = hashlib.sha256(json.dumps([made_of, SESSION], ensure_ascii=False, sort_keys=True, default=str).encode())
    for module in MADE_BY[kind]:
        whole.update(_source(module))
    return whole.hexdigest()


# ---- as they are kept

def _pack_day(day: DayTicks) -> bytes:
    whole = [array("i", (round(value * 60 * MILLIS) for value in day.at)), *(array("i", (round(value * PRICES) for value in column)) for column in (day.last, day.bid, day.ask))]
    return zlib.compress(b"".join(column.tobytes() for column in whole), 1)


def _unpack_day(blob: bytes, kind: str) -> DayTicks:
    whole = array("i")
    whole.frombytes(zlib.decompress(blob))
    size = len(whole) // 4
    prices = {value: value / PRICES for value in set(whole[size:])}   # one number for each price, however often it stood
    return DayTicks.standing(array("d", (value / MILLIS / 60 for value in whole[:size])),
                             *([prices[value] for value in whole[size * at:size * (at + 1)]] for at in (1, 2, 3)), kind)


def _pack_held(core: AccountingCore, held: Held) -> dict[str, Any]:
    return {"left": held.left, "kind": held.kind, "under": held.under, "hits": hits_of(core, held.trade)._asdict(),
            "further": held.further and _pack_held(core, held.further)}


def _unpack_held(kept: dict[str, Any], trade: Trade) -> Held:
    trade.hits = Hits(**{way: {int(ticks): tuple(hit) for ticks, hit in hits.items()} for way, hits in kept["hits"].items()})
    return Held(trade, {way: {int(value): Left(*left) for value, left in values.items()} for way, values in kept["left"].items()},
                kept["kind"], kept["under"], kept["further"] and _unpack_held(kept["further"], trade.kept_on()))


class Kept:
    def __init__(self, bars: TradeDayBars) -> None:
        self._bars = bars

    def _of(self, kind: str, made_of: dict[str, Any], read: Callable[[str, bytes], Any], make: Callable[[Iterable[str]], Iterable[tuple[str, Any, bytes]]]) -> dict[str, Any]:
        """The value of each name in `made_of`: the kept one, else what `make` yields for it (name, value, as it is kept)."""
        digests = {name: _digest(kind, inputs) for name, inputs in made_of.items()}
        found = {name: read(name, blob) for name, blob in self._bars.kept(kind, digests)}
        made = [(name, value, blob) for name, value, blob in make([name for name in made_of if name not in found])]
        if made:
            self._bars.keep(kind, [(name, digests[name], blob) for name, _value, blob in made])
        return {**found, **{name: value for name, value, _blob in made}}

    def days(self, wanted: Iterable[tuple[str, str]], kind_of: Callable[[str], str]) -> dict[tuple[str, str], DayTicks]:
        """The held ones of `wanted` (code, date), print by print."""
        stamps = self._bars.stamps()
        names = {f"{code} {day}": (code, day) for code, day in wanted if stamps.get((code, day), ("", ""))[1]}

        def make(missing: Iterable[str]) -> Iterable[tuple[str, DayTicks, bytes]]:
            for (code, day), rows in self._bars.read_ticks([names[name] for name in missing]):
                ticks = DayTicks.of(rows, kind_of(code))
                if ticks:
                    yield f"{code} {day}", ticks, _pack_day(ticks)

        found = self._of(DAY, {name: [stamps[key][1], kind_of(key[0])] for name, key in names.items()}, lambda name, blob: _unpack_day(blob, kind_of(names[name][0])), make)
        return {names[name]: day for name, day in found.items()}

    def pairs(self, core: AccountingCore, trades: Iterable[Trade]) -> dict[int, Held]:
        """read_held of each of `trades`, which must be covered."""
        return self._each(PAIR, core, trades, lambda trade: read_held(core, trade), lambda held: _pack_held(core, held), _unpack_held)

    def courses(self, core: AccountingCore, trades: Iterable[Trade]) -> dict[int, Course]:
        """course_of each of `trades`, which must be covered."""
        return self._each(COURSE, core, trades, lambda trade: course_of(core, trade), Course.wire, lambda kept, _trade: Course(**kept))

    def _each(self, kind: str, core: AccountingCore, trades: Iterable[Trade], work: Callable[[Trade], Any], pack: Callable[[Any], Any], unpack: Callable[[Any, Trade], Any]) -> dict[int, Any]:
        """What `work` makes of each pair, by the pair's id."""
        stamps, by_name = self._bars.stamps(), {}
        for trade in trades:
            facts = {key: value for key, value in trade.row.items() if key != "id"}   # the ledger numbers its pairs anew
            name, same = hashlib.sha256(json.dumps(facts, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest(), 0
            while f"{name} {same}" in by_name:   # two pairs may be alike in everything
                same += 1
            by_name[f"{name} {same}"] = trade

        def make(missing: Iterable[str]) -> Iterable[tuple[str, Any, bytes]]:
            for name in missing:
                made = work(by_name[name])
                yield name, made, zlib.compress(json.dumps(pack(made), separators=(",", ":")).encode())

        found = self._of(kind, {name: [name, str(core.tw_fee_rate), core.instrument_kind(trade.code), stamps.get((trade.code, trade.date))] for name, trade in by_name.items()},
                         lambda name, blob: unpack(json.loads(zlib.decompress(blob)), by_name[name]), make)
        return {by_name[name].id: made for name, made in found.items()}

    def model(self, day: str, codes: frozenset[str], signature: Any, read: Callable[[str, frozenset[str]], list[tuple[str, int, dict[str, float]]]]) -> list[tuple[str, int, dict[str, float]]]:
        """What the model said of `codes` on `day`; `signature`: the state of the record it is read from (None: there is none)."""
        if signature is None:
            return []

        def make(missing: Iterable[str]) -> Iterable[tuple[str, Any, bytes]]:
            for name in missing:
                said = read(day, codes)
                yield name, said, zlib.compress(json.dumps(said, separators=(",", ":")).encode())

        return self._of(MODEL, {day: [sorted(codes), signature]}, lambda _name, blob: [(code, minute, slots) for code, minute, slots in json.loads(zlib.decompress(blob))], make)[day]
