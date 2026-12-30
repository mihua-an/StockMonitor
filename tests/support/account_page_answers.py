"""What the ledger service answers 帳務中心's pages over a small made-up ledger. The renderer's tests draw the pages from
these answers (tests/fixtures/account_page_answers.json), and tests/test_account_page_answers.py fails when the service
answers otherwise, so the two sides cannot drift apart. Write the file again: python -m tests.support.account_page_answers"""
from __future__ import annotations

import json
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from fastapi import FastAPI

from service.account.daytrade_plan import Plan
from service.account.daytrade_review import Industry
from service.account.daytrade_review_service import DaytradeReview
from service.account.daytrade_rules import RuleBook
from service.account.trade_day_bars import TradeDayBars
from tests.asgi_client import AsgiClient
from tests.support.paper_desk import make_desk

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "account_page_answers.json"
TODAY = "2026-11-03"
TAIPEI = timezone(timedelta(hours=8))   # the machine's own zone would give CI (UTC) another answer
NAMES = {"2330": "台積電", "2317": "鴻海", "2603": "長榮"}
PREFIX = "/api/paper-wallet"

# trade id, day, code, action, price, time, shares
TRADES = [
    ("B1", "2026-10-14", "2330", "買進", 100, "10:00:00", 2000),   # 1,000 of it stay held
    ("S1", "2026-10-15", "2330", "賣出", 110, "10:00:00", 1000),   # 一般, a win
    ("B2", "2026-10-15", "2317", "買進", 50, "09:30:00", 1000),    # 當沖 多, a win
    ("S2", "2026-10-15", "2317", "賣出", 52, "11:00:00", 1000),
    ("S3", "2026-11-02", "2317", "賣出", 50, "09:05:20", 1000),    # 當沖 空, a loss
    ("B3", "2026-11-02", "2317", "買進", 53, "09:20:41", 1000),
    ("B4", "2026-11-02", "2603", "買進", 200, "09:10:00", 1000),   # 當沖 多, a loss
    ("S4", "2026-11-02", "2603", "賣出", 198, "12:30:00", 1000),
    ("B5", "2026-11-03", "2603", "買進", 199, "09:40:00", 1000),   # bought twice the same: held
    ("B6", "2026-11-03", "2603", "買進", 199, "09:40:00", 1000),
]
# (market, code, day) -> the first bar's minute and the closes of a bar every ten minutes. 2317's second day is not held.
PATHS = {
    ("STK", "2317", "2026-10-15"): (560, 50, 50, 51, 52, 53, 52, 52, 52, 52, 52, 52, 51),
    ("STK", "2603", "2026-11-02"): (540, 200, 200, 201, 203, 199, 197, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 198, 199),
    ("IDX", "TAIEX", "2026-10-15"): (540, 100, 101, 102), ("IDX", "TAIEX", "2026-11-02"): (540, 100, 99, 98, 97),
    ("IDX", "IX0033", "2026-11-02"): (540, 100, 101, 102, 103),
    # The day before, for its close.
    ("STK", "2603", "2026-10-30"): (540, 190, 190), ("IDX", "TAIEX", "2026-10-30"): (540, 100, 100), ("IDX", "IX0033", "2026-10-30"): (540, 100, 100),
}
INDUSTRIES = {"2317": Industry("其他電子業"), "2603": Industry("航運業", "IX0033")}
# 調整試算 as the page opens.
PLAN = Plan().named()
READS: list[tuple[str, dict[str, str]]] = [
    *(("overview", {"period": period}) for period in ("all", "week", "month", "m3")),
    ("days", {}), *(("day", {"date": day}) for day in ("2026-11-03", "2026-11-02", "2026-10-15", "2026-10-14")),
    ("trades", {"kind": "all", "side": "all"}), ("trades", {"kind": "daytrade", "side": "all"}), ("trades", {"kind": "all", "side": "sell"}),
    ("trades", {"period": "month", "kind": "all", "side": "all"}), ("trades", {"start": "2026-11-02", "end": "2026-11-03", "kind": "all", "side": "all"}),
    ("trades", {"query": "2330", "kind": "all", "side": "all"}), ("trades", {"query": "2330 台積電", "kind": "all", "side": "all"}),
    ("reconciliation", {"code": "2330", "broker_qty": "2000"}), ("reconciliation", {"code": "2330", "broker_qty": "1000"}),
    *(("pairs", {"kind": kind, "result": "all"}) for kind in ("all", "normal", "long", "short")), ("pairs", {"kind": "all", "result": "loss"}),
    ("pairs", {"period": "month", "kind": "long", "result": "all"}), ("pairs", {"start": "2026-11-02", "end": "2026-11-03", "kind": "long", "result": "all"}),
    ("pairs", {"start": "2026-11-02", "end": "2026-11-02", "kind": "all", "result": "all"}),
    ("pairs", {"start": "2026-10-15", "end": "2026-10-15", "kind": "all", "result": "all"}),
    ("stocks", {"kind": "all"}), ("stocks", {"kind": "short"}), *(("stocks", {"kind": "all", "query": query}) for query in ("長", "17", "2330 台積電")),
    *(("stock", {"code": code, "kind": "all"}) for code in ("2330", "2317", "2603")), ("stock", {"code": "2317", "kind": "short"}),
    ("checks", {}), *(("daytrade-analysis", scope) for scope in ({}, {"scope": "long"})),
    *(("daytrade-review", asked) for asked in ({"stop": "5"}, {"stop": "10"}, *({"stop": "5", **scope} for scope in ({"without": "B2|S2"}, {"start": "2026-11-01"}, {"period": "month"}, {"scope": "long"})))),
    *(("daytrade-review/plan", {**PLAN, **changed}) for changed in ({}, {"on": "no_long"}, {"on": "no_long", "no_long": "none"}, {"stop": "10"}, {"on": "turn,stop"}, {"on": "turn,stop", "stop": "10"}, {"on": "turn,stop,trail", "stop": "10"}, {"on": "cut"})),
    *(("daytrade-review/plan", {**PLAN, **changed}) for changed in ({"on": "no_long", "without": "B2|S2"}, {"start": "2026-11-01"})),
    *(("daytrade-review/plan", {**PLAN, "avoid": "side.long+weekday.0", **changed}) for changed in ({"on": "avoid"}, {"on": "turn,stop,avoid", "stop": "10"}, {"stop": "10"})), ("daytrade-review/plan", {**PLAN, "on": "avoid"}), ("daytrade-review/plan", {**PLAN, "avoid": "side.long+weekday.0", "on": "back", "back": "2", "stop": "10"}),
    *(("daytrade-review/markets", asked) for asked in ({}, {"weekday": "0"}, {"weekday": "0", "side": "long"}, {"index": "weak"})),
    ("daytrade-review/rules", {}), ("daytrade-review/order", {}),
    *(("daytrade-review/every", asked) for asked in ({}, {"first": "up"}, {"period": "month"}, {"scope": "long"}, {"start": "2026-11-01"}, {"without": "B2|S2"})), *(("daytrade-review/progress", {"at": at}) for at in ("5", "60")),
    ("daytrade-review/after", {"source": "exit", "value": "0", "at": "60"}), ("daytrade-review/after", {"source": "stop", "value": "5", "at": "60"}), *(("daytrade-review/big", {"count": count, "stop": "5"}) for count in ("5", "10")),
    *(("daytrade-review/boards", {"when": "entry", **asked}) for asked in ({}, {"scope": "long"}, {"scope": "long", "kind": "平平漲"}, {"time": "09:10~09:20"})),
    *(("daytrade-review/day", {"date": day, "code": code}) for day, code in (("2026-11-02", "2603"), ("2026-11-02", "2317"), ("2026-10-15", "2317"))),
]


def answers() -> dict[str, dict]:
    """The path and query of every read a page makes in the tests, with its answer."""
    from fastapi import APIRouter

    from api.routes.account_routes import _add_daytrade_review_routes, _add_ledger_read_routes
    from service.account import capital

    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        _desk, ledger, _clock = make_desk(Path(folder))
        ledger.security_master_path.write_text("code,name" + "".join(f"\n{code},{name}" for code, name in NAMES.items()) + "\n", encoding="utf-8")
        ledger.local_input.import_matched_orders([
            {"order_id": trade_id, "trade_date": day, "code": code, "action": action, "fills": [{"qty": qty, "price": price}], "trade_time": time, "reasons": []}
            for trade_id, day, code, action, price, time, qty in TRADES
        ])
        router, book = APIRouter(), RuleBook(Path(folder) / "rules.json", lambda: datetime(2026, 11, 2, 8))
        _add_ledger_read_routes(router, PREFIX, ledger)
        bars = TradeDayBars(Path(folder) / "bars.db", fetch=lambda *_asked: {}, local=lambda *_key: [], clock=lambda: datetime(2026, 11, 3, 15, tzinfo=TAIPEI))
        for (market, code, day), (start, *closes) in PATHS.items():
            bars.save(market, code, day, [[start + 10 * step, close, close, close, close, 1] for step, close in enumerate(closes)], "test")
        _add_daytrade_review_routes(router, PREFIX, DaytradeReview(ledger, bars, industry=lambda code: INDUSTRIES[code], model_records=lambda _day, _codes: [], model_signature=lambda _day: None, rules=book))
        app = FastAPI()
        app.include_router(router)
        found: dict[str, dict] = {}
        with AsgiClient(app) as client, patch.object(capital, "market_today", lambda _market, _now=None: TODAY):
            for path, query in READS:
                params = {"market": "台股", **query}
                response = client.get(f"{PREFIX}/{path}", params=params)
                assert response.status_code == 200, (path, query, response.text)
                # "~" as a browser's URLSearchParams writes it.
                query_text = urlencode(sorted(params.items())).replace("~", "%7E")
                found[f"/{path}?{query_text}"] = response.json()
            # 我的規則 once a stop was kept as one.
            book.keep({"on": "stop", "stop": "5"})
            found["rules kept"] = client.get(f"{PREFIX}/daytrade-review/rules", params={"market": "台股"}).json()
        found["/positions"] = {"ok": True, "positions": ledger.get_positions()}
        return found


if __name__ == "__main__":
    # A read each line: a change of one answer is a change of one line.
    lines = ",\n".join(f"{json.dumps(read, ensure_ascii=False)}: {json.dumps(answer, ensure_ascii=False, sort_keys=True, separators=(',', ':'))}" for read, answer in sorted(answers().items()))
    FIXTURE.write_text(f"{{\n{lines}\n}}\n", encoding="utf-8", newline="\n")
    print(f"wrote {FIXTURE} at {datetime.now():%H:%M:%S}")
