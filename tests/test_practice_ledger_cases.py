"""交易模擬 pairs a day's trades as the paper ledger does: the cases of tests/fixtures/practice_ledger_cases.json are the
ledger's own answers (this file), and the page's ledger.js gives the same (tests/trade_simulator_ledger_contract.mjs).

`python tests/test_practice_ledger_cases.py` writes the fixture again after the ledger's rules changed.
"""
from __future__ import annotations

import json
import random
from decimal import Decimal
from pathlib import Path
from typing import Any

from service.account.accounting_core import AccountingCore
from service.account.capital import CapitalTrade, simulate, used_limit

FIXTURE = Path(__file__).parent / "fixtures" / "practice_ledger_cases.json"
DAY = "2026-12-23"
CODES = {"stock": "2344", "etf": "0050"}
ACTIONS = {1: "買進", -1: "賣出"}


class Core(AccountingCore):
    """The kind by the case, not by the security master of this computer."""

    @staticmethod
    def instrument_kind(code: str) -> str:
        return next(kind for kind, known in CODES.items() if known == code)


def clock(second: int) -> str:
    return f"{9 + second // 3600:02d}:{second // 60 % 60:02d}:{second % 60:02d}"


def ledger_answer(kind: str, trades: list[dict[str, Any]]) -> dict[str, Any]:
    core, code = Core(), CODES[kind]
    rows = [{"trade_id": str(i), "trade_date": DAY, "market": "台股", "action": ACTIONS[t["side"]], "code": code, "source_order": i,
             "trade_time": clock(t["at"]), "trade_info": core.order_trade_info(t["fills"])} for i, t in enumerate(trades)]
    orders, errors = core._build_orders(rows)
    assert not errors, errors
    legs = core._split_orders_to_legs(orders)
    cash = sum((core.trade_cash(leg.action, leg.gross_amount, leg.fee, leg.tax) for leg in legs), Decimal(0))
    day, problems = core._match_day_trades(legs)
    ordinary, positions, more = core._match_normal_trades(legs)
    assert not problems and not more
    held = positions.get(("台股", code))
    capital = [CapitalTrade(o.trade_id, DAY, o.trade_time, o.source_order, "台股", o.action, code, o.qty, o.gross_amount) for o in orders]
    outcomes = simulate(capital)
    number = lambda value: float(value) if value % 1 else int(value)
    return {"pairs": [{"direction": m["direction"] or "多", **{name: number(m[name]) for name in ("qty", "buy_amount", "sell_amount", "buy_fee", "sell_fee", "tax", "profit")}} for m in [*day, *ordinary]],
            "position": held and {"qty": number(held["qty"]), "cost": number(held["cost"])},
            "cash": number(cash),
            "used": round(float(used_limit(capital, "台股", DAY, outcomes)), 2), "violation": outcomes[orders[-1].trade_id].violation != ""}


def cases() -> list[dict[str, Any]]:
    named = [
        ("多單一趟", "stock", [(1, 10, [(1000, 57.2)]), (-1, 60, [(1000, 57.8)])]),
        ("空單一趟，回補不算額度", "stock", [(-1, 10, [(2000, 63.3)]), (1, 400, [(2000, 62.9)])]),
        ("ETF 的稅", "etf", [(1, 10, [(1000, 90.5)]), (-1, 60, [(1000, 91.0)])]),
        ("分批成交、分批出場", "stock", [(1, 5, [(1000, 100.0), (2000, 100.5)]), (-1, 90, [(1000, 101.0)]), (-1, 95, [(2000, 99.9)])]),
        ("一次出場配對兩筆進場", "stock", [(1, 5, [(1000, 48.35)]), (1, 9, [(1000, 48.4)]), (-1, 90, [(2000, 48.6)])]),
        ("零股只有買", "stock", [(1, 5, [(300, 48.35)])]),
        ("零股當天不能賣", "stock", [(1, 5, [(300, 48.35)]), (-1, 90, [(100, 48.6)])]),
        ("反手：多單出場同時放空", "stock", [(1, 5, [(1000, 120.0)]), (-1, 60, [(3000, 121.0)])]),
        ("空單回補後再買，賣出是平倉", "stock", [(-1, 10, [(10000, 48.65)]), (1, 200, [(10000, 49.25)]), (1, 400, [(4000, 49.3)]), (-1, 900, [(4000, 49.9)])]),
        ("放空中買零股，整股回補不算額度", "stock", [(-1, 10, [(1000, 50.0)]), (1, 60, [(500, 50.1)]), (1, 90, [(1000, 50.2)])]),
        ("沒平倉", "stock", [(1, 5, [(2000, 72.4)]), (-1, 60, [(1000, 72.9)])]),
        ("最低手續費", "stock", [(1, 5, [(1000, 0.55)]), (-1, 60, [(1000, 0.56)])]),
    ]
    out = [{"name": name, "kind": kind, "trades": [{"side": side, "at": at, "fills": [list(fill) for fill in fills]} for side, at, fills in trades]} for name, kind, trades in named]
    draw = random.Random(1226)
    for number in range(40):
        trades = []
        for at in sorted(draw.sample(range(16200), draw.randint(2, 8))):
            fills = [[draw.randint(1, 4) * 1000 if draw.random() < 0.9 else draw.randint(1, 999), draw.randrange(1000, 2000) / 20] for _ in range(draw.randint(1, 3))]
            whole = [fill for fill in fills if fill[0] % 1000 == 0]
            side = draw.choice((1, -1))
            trades.append({"side": side, "at": at, "fills": whole or ([fills[0]] if side > 0 else [[1000, fills[0][1]]])})
        out.append({"name": f"隨機 {number + 1}", "kind": draw.choice(("stock", "etf")), "trades": trades})
    return out


def document() -> dict[str, Any]:
    core = Core()
    return {"about": "A practice day's trades and what the paper ledger makes of them (tests/test_practice_ledger_cases.py writes and checks it; tests/trade_simulator_ledger_contract.mjs).",
            "terms": {kind: {"ordinary": core.tw_closing_terms_of_kind(kind), "day_trade": core.tw_closing_terms_of_kind(kind, "當沖")} for kind in CODES},
            "cases": [{**case, "answer": ledger_answer(case["kind"], case["trades"])} for case in cases()]}


def test_the_shared_cases_are_the_ledgers_own_answers():
    kept = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert kept["terms"] == document()["terms"]
    for case in kept["cases"]:
        assert ledger_answer(case["kind"], case["trades"]) == case["answer"], case["name"]
    assert Decimal(kept["terms"]["stock"]["day_trade"]["sell_tax_rate"]) * 2 == Decimal(kept["terms"]["stock"]["ordinary"]["sell_tax_rate"])


if __name__ == "__main__":
    text = document()
    lines = ",\n".join("  " + json.dumps(case, ensure_ascii=False) for case in text.pop("cases"))
    FIXTURE.write_text(json.dumps(text, ensure_ascii=False, indent=1)[:-2] + ',\n "cases": [\n' + lines + "\n ]\n}\n", encoding="utf-8", newline="\n")
