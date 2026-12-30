"""交易模擬's API: the days, a day's files as they are stored, what a round needs of the App, and the practice record."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI

from api.routes.trade_simulator_routes import TradeSimulatorRouteDependencies, create_trade_simulator_router
from service.account.accounting_core import AccountingCore
from service.platform.http.errors import register_error_handlers
from service.trade_simulator import days
from service.trade_simulator.reads import SimulatorReads
from service.trade_simulator.rounds import PracticeRounds
from tests.asgi_client import AsgiClient

DAY = "2026-12-23"
ROUND = {"day": DAY, "stocks": [{"code": "2344", "name": "華邦電", "count": 2, "mine": -751.4, "actual": None}]}


@pytest.fixture
def client(tmp_path):
    root = tmp_path / "simulator"
    (root / DAY).mkdir(parents=True)
    (root / DAY / "trades.zst").write_bytes(b"packed")
    (root / "days.json").write_text(json.dumps({"schema": days.SCHEMA, "checked_at": "2026-12-23T14:00:00+08:00", "days": {
        DAY: {"state": "ready", "format": days.FORMAT, "codes": ["2344"], "us": ["US.TSM"]}, "2026-12-09": {"state": "left_out", "reason": "x"}}}), encoding="utf-8")
    pair = {"code": "2344", "qty": 1000, "profit": 499.6, "entry": {"buy": False, "price": 101.5, "time": "09:02"}, "exit": {"price": 101.0, "time": "09:05"}}
    actual = SimpleNamespace(get_realized=lambda code, **asked: [pair] if asked == {"market": "台股", "realized_date": DAY, "trade_type": "當沖"} else [])
    paper = SimpleNamespace(get_capital_settings=lambda: {"markets": {"台股": {"initial_principal": "3000000", "daily_limit": "700000"}}}, accounting_core=AccountingCore())
    catalog = SimpleNamespace(metadata=lambda source, code: {"name": {"2344": "華邦電"}.get(code, ""), "type": "stock", "market": "tse"})
    reads = SimulatorReads(lambda: root, catalog=catalog, industry_index=lambda code: {"code": "IX0028"}, actual=actual, paper=paper, large_order_rule=lambda: {"rule_id": "r"})
    app = FastAPI()
    register_error_handlers(app)
    app.include_router(create_trade_simulator_router(TradeSimulatorRouteDependencies(days=reads, rounds=PracticeRounds(tmp_path / "data" / "rounds.json"))))
    with AsgiClient(app) as http:
        yield SimpleNamespace(http=http, root=root, tmp=tmp_path)


def test_the_days_that_can_be_drawn_and_their_files(client):
    assert client.http.get("/api/trade-simulator/days").json() == {"ok": True, "days": [DAY], "checked_at": "2026-12-23T14:00:00+08:00"}
    answer = client.http.get(f"/api/trade-simulator/files/{DAY}/trades.zst")
    assert answer.status_code == 200 and answer.headers["content-encoding"] == "zstd"
    assert answer.content == b"packed", "sent as it is stored; the browser unpacks it"
    for path in (f"files/{DAY}/days.json", "files/2026-12-09/trades.zst", f"files/{DAY}/books.zst", "session?day=2026-12-09"):
        assert client.http.get(f"/api/trade-simulator/{path}").status_code == 404, path


def test_an_unreadable_ledger_is_an_error_not_no_days(client):
    (client.root / "days.json").write_text("{", encoding="utf-8")
    assert client.http.get("/api/trade-simulator/days").json()["ok"] is False


def test_a_round_gets_the_names_the_money_the_terms_and_what_was_really_done(client):
    session = client.http.get("/api/trade-simulator/session", params={"day": DAY}).json()
    assert session["names"]["2344"] == {"name": "華邦電", "type": "stock", "market": "tse", "industry_name": "", "index": "IX0028"}
    assert session["names"]["US.TSM"]["name"] == "US.TSM" and session["names"]["US.TSM"]["index"] is None
    # The hours the engine runs by are config/trading_sessions.json's.
    assert session["hours"] == {"stock": {"open": 540, "close": 810, "last_continuous": 804, "publication": 813, "late_allowance_ms": 5000},
                                "index": {"open": 540, "close": 810, "last_continuous": 810, "publication": 813, "late_allowance_ms": 5000},
                                "futures": {"open": 525, "close": 825, "last_continuous": 825, "publication": None, "late_allowance_ms": 5000},
                                "night": {"open": 900, "close": 1740, "last_continuous": 1740, "publication": None, "late_allowance_ms": 5000},
                                "us": [{"session": "OVERNIGHT", "open": 0, "close": 239, "continues": True}, {"session": "PRE", "open": 240, "close": 569, "continues": False},
                                       {"session": "REGULAR", "open": 570, "close": 959, "continues": False}, {"session": "POST", "open": 960, "close": 1199, "continues": False},
                                       {"session": "OVERNIGHT", "open": 1200, "close": 1439, "continues": False}],
                                "orders_from": 510}
    assert session["capital"] == {"principal": 3000000.0, "limit": 700000.0} and session["large_order"] == {"rule_id": "r"}
    assert session["terms"]["stock"]["day_trade"]["sell_tax_rate"] == "0.0015" and session["price_policy"]["tick_tables"]
    assert session["actual"] == {"2344": [{"side": -1, "qty": 1000, "in": 101.5, "out": 101.0, "in_time": "09:02", "out_time": "09:05", "profit": 500}]}


def test_finished_rounds_are_kept_newest_first_in_a_record_of_their_own(client):
    assert client.http.get("/api/trade-simulator/rounds").json() == {"ok": True, "rounds": []}
    client.http.post("/api/trade-simulator/rounds", json=ROUND)
    rounds = client.http.post("/api/trade-simulator/rounds", json={**ROUND, "day": "2026-12-24"}).json()["rounds"]
    assert [round_["day"] for round_ in rounds] == ["2026-12-24", DAY] and rounds[1]["stocks"][0]["mine"] == -751 and rounds[1]["stocks"][0]["actual"] is None
    assert [path.name for path in (client.tmp / "data").iterdir()] == ["rounds.json"]


@pytest.mark.parametrize("change", [{"day": "yesterday"}, {"stocks": []}, {"stocks": [{"code": "../x", "count": 1, "mine": 0}]}, {"stocks": [{"code": "2344", "count": 0, "mine": 0}]},
                                    {"stocks": [{"code": "2344", "count": 1, "mine": "NaN"}]}])
def test_what_is_not_a_round_is_refused_and_nothing_is_written(client, change):
    answer = client.http.post("/api/trade-simulator/rounds", json={**ROUND, **change})
    assert answer.status_code == 422 or answer.status_code == 400, answer.text
    assert not (client.tmp / "data" / "rounds.json").exists()


def test_a_damaged_record_is_never_written_over(tmp_path):
    path = tmp_path / "rounds.json"
    path.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError):
        PracticeRounds(path).add(ROUND)
    assert path.read_text(encoding="utf-8") == "{}"
