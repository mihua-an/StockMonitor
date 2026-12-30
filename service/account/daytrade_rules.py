"""我的規則: the changes the user decided to keep (a daytrade_plan.Plan), since when, and whether the trades made after that
kept to them. Trades made before a rule was written cannot say whether it works; only these can."""
from __future__ import annotations

import json
import threading
from collections import defaultdict
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from statistics import fmean
from typing import Any, Callable, Mapping

from service.account.daytrade_markets import avoidable
from service.account.daytrade_plan import LEAVING, Plan, Simulator
from service.account.daytrade_stops import Trade
from service.platform.atomic_files import write_json_atomic

# What the ledger cannot show to have been kept: how long a winner would otherwise have been held, and whether a trade on
# the other side was the turn the rule asks for.
UNCHECKED = ("turn", "longer_long", "longer_short")
MINUTE = "%Y-%m-%dT%H:%M"


class RuleBook:
    """The rules of one ledger in `path`: every set the user kept, the last one in force until it is ended."""

    def __init__(self, path: Path, clock: Callable[[], datetime] = datetime.now) -> None:
        self._path, self._clock, self._lock = Path(path), clock, threading.Lock()

    def sets(self) -> list[dict[str, Any]]:
        return json.loads(self._path.read_text(encoding="utf-8"))["sets"] if self._path.exists() else []

    def keep(self, asked: Mapping[str, str] | None) -> None:
        """Ends the set in force and, with `asked` (a plan as a request names it), starts that one."""
        now = self._clock().strftime(MINUTE)
        if asked is not None and not Plan.read(asked).on:
            raise ValueError("a set of rules needs at least one")
        with self._lock:
            sets = [{**item, "until": item["until"] or now} for item in self.sets()]
            # A set ended in the minute it was written was a slip, not a rule.
            sets = [item for item in sets if item["until"] != item["since"]]
            if asked is not None:
                sets.append({"since": now, "until": "", "plan": dict(asked)})
            write_json_atomic(self._path, {"sets": sets}, durable=True, indent=1)


def _when(trade: Trade) -> str:
    # Without its time a trade counts from the end of its day: whether it came after the rule is not known.
    minute = trade.entry if trade.timed else 0
    return f"{trade.date}T{minute // 60:02d}:{minute % 60:02d}"


def _figures(trades: list[Trade], broken: Mapping[int, tuple[list[str], float]]) -> dict[str, Any]:
    results, lost = [trade.profit for trade in trades], [trade.profit for trade in trades if trade.profit < 0]
    found = [broken[trade.id] for trade in trades if trade.id in broken]
    return {"count": len(trades), "days": len({trade.date for trade in trades}), "profit": round(sum(results)), "wins": sum(value > 0 for value in results),
            "average": round(fmean(results)) if results else None, "average_loss": round(fmean(lost)) if lost else None,
            "broken": len(found), "broken_change": round(sum(change for _by, change in found))}


def _days(trades: list[Trade], broken: Mapping[int, tuple[list[str], float]]) -> list[dict[str, Any]]:
    """Each day traded under the rules, the last first: how many of its trades kept to them, and what the others gave up or
    gained by not."""
    days: dict[str, list[Trade]] = defaultdict(list)
    for trade in trades:
        days[trade.date].append(trade)
    return [{"date": day, "count": len(rows), "broken": len(found := [trade for trade in rows if trade.id in broken]), "profit": round(sum(trade.profit for trade in rows)),
             "change": round(sum(broken[trade.id][1] for trade in found)), "unseen": sum(not trade.covered for trade in rows), "pair_ids": [trade.id for trade in rows]}
            for day, rows in sorted(days.items(), reverse=True)]


def _set(simulator: Simulator, item: Mapping[str, Any], since: str) -> dict[str, Any]:
    plan = Plan.read(item["plan"])
    checked = [key for key in sorted(plan.on) if key not in UNCHECKED]
    broken = simulator.broken(replace(plan, on=frozenset(checked)))
    trades = sorted(simulator.trades, key=_when, reverse=True)
    after = [trade for trade in trades if since <= _when(trade) and (not item["until"] or _when(trade) < item["until"])]
    before = [trade for trade in trades if _when(trade) < since]
    by = []
    for key in checked:
        found = [trade for trade in after if trade.id in broken and key in broken[trade.id][0]]
        by.append({"key": key, "count": len(found), "change": round(sum(broken[trade.id][1] for trade in found)), "pair_ids": [trade.id for trade in found]})
    needs_path = bool(LEAVING & set(checked))
    return {
        "since": item["since"], "until": item["until"], "from": since, "plan": item["plan"], "on": sorted(plan.on), "unchecked": [key for key in sorted(plan.on) if key in UNCHECKED],
        "days": _days(after, broken),
        "before": _figures(before, broken), "after": _figures(after, broken), "early": sum(_when(trade) < item["since"] for trade in after),
        "unseen": sum(not trade.covered for trade in after) if needs_path else 0, "by": by,
        "trades": [{"id": trade.id, "by": broken[trade.id][0], "change": round(broken[trade.id][1])} for trade in after if trade.id in broken],
        "pairs": [trade.row for trade in after],
    }


def rules_answer(simulator: Simulator, sets: list[dict[str, Any]], since: str = "") -> dict[str, Any]:
    """The set in force -- its trades counted from the day `since` when one is given, else from when it was written -- and
    the ones before it that traded at all."""
    if since:
        datetime.strptime(since, "%Y-%m-%d")
    current = next((item for item in sets if not item["until"]), None)
    past = [found for item in reversed(sets) if item["until"] and (found := _set(simulator, item, item["since"]))["after"]["count"]]
    return {"current": _set(simulator, current, f"{since}T00:00" if since else current["since"]) if current else None, "traits": avoidable(),
            "past": [{key: item[key] for key in ("since", "until", "plan", "on", "after")} for item in past]}
