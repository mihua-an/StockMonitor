"""帳務中心's pages are answered by the ledger service: their filters, totals and figures (account_views_service)."""
from __future__ import annotations

from datetime import datetime, timedelta

import pytest
from fastapi import FastAPI

from service.account import account_read_service as read_service, capital, ledger_days
from service.account.account_read_service import Security
from tests.asgi_client import AsgiClient
from tests.support.paper_desk import make_desk


def _fill(trade_id, day, code, action, price, time, qty=1000):
    return {"order_id": trade_id, "trade_date": day, "code": code, "action": action, "fills": [{"qty": qty, "price": price}],
            "trade_time": time, "reasons": []}


@pytest.fixture()
def ledger(tmp_path):
    _desk, ledger, _clock = make_desk(tmp_path)
    ledger.local_input.import_matched_orders([
        _fill("B1", "2026-10-14", "2330", "買進", 100, "10:00:00", 2000),   # 1,000 of it stay held
        _fill("S1", "2026-10-15", "2330", "賣出", 110, "10:00:00"),         # 一般, a win
        _fill("B2", "2026-10-15", "2317", "買進", 50, "09:30:00"),          # 當沖 多, a win
        _fill("S2", "2026-10-15", "2317", "賣出", 52, "11:00:00"),
        _fill("S3", "2026-11-02", "2317", "賣出", 50, "09:05:00"),          # 當沖 空, a loss
        _fill("B3", "2026-11-02", "2317", "買進", 53, "09:20:00"),
    ])
    return ledger


ids = lambda answer: [row["trade_id"] for row in answer["items"]]


def test_trades_carry_what_is_held_after_each_and_the_money_that_moved(ledger):
    answer = ledger.get_trades("台股")
    assert ids(answer) == ["B3", "S3", "S2", "S1", "B2", "B1"]
    rows = {row["trade_id"]: row for row in answer["items"]}
    assert [rows[key]["after_qty"] for key in ("B1", "S1", "B2", "S2", "S3", "B3")] == [2000, 1000, 1000, 0, -1000, 0]
    assert rows["B1"]["cash"] == -(200000 + rows["B1"]["fee"])
    assert rows["S1"]["cash"] == 110000 - rows["S1"]["fee"] - rows["S1"]["tax"]
    assert (rows["B1"]["trade_types"], rows["S2"]["trade_types"]) == (["一般"], ["當沖"])
    totals = answer["totals"]
    assert (totals["count"], totals["buy_qty"], totals["sell_qty"]) == (6, 4000, 3000)
    assert totals["cash"] == pytest.approx(sum(row["cash"] for row in answer["items"]))
    assert answer["stock"] is None


@pytest.mark.parametrize("filters, expected", [
    ({"query": "2330"}, ["S1", "B1"]), ({"query": "23"}, ["B3", "S3", "S2", "S1", "B2", "B1"]), ({"query": "9999"}, []), ({"query": "30"}, []),
    ({"start": "2026-10-15", "end": "2026-10-15"}, ["S2", "S1", "B2"]), ({"kind": "normal"}, ["S1", "B1"]),
    ({"kind": "daytrade", "side": "buy"}, ["B3", "B2"]), ({"side": "sell", "end": "2026-10-31"}, ["S2", "S1"]),
])
def test_trades_are_filtered_by_stock_dates_kind_and_side(ledger, filters, expected):
    assert ids(ledger.get_trades("台股", **filters)) == expected


@pytest.mark.parametrize("query, codes, one", [
    ("2881", {"2881", "2881A"}, False), ("富邦金", {"2881", "2881A"}, False), ("2881 富邦金", {"2881"}, True), ("2881a 富邦金甲特", {"2881A"}, True),
    ("30", {"3008"}, True), ("81", set(), False),
])
def test_a_search_finds_the_same_stocks_on_every_page(tmp_path, query, codes, one):
    desk, ledger, _clock = make_desk(tmp_path)
    ledger.security_master_path.write_text("code,name\n2881,富邦金\n2881A,富邦金甲特\n3008,大立光\n", encoding="utf-8")
    for number, code in enumerate(("2881", "2881A", "3008")):
        ledger.local_input.import_matched_orders([_fill(f"B{number}", "2026-10-15", code, "買進", 50, "09:30:00"), _fill(f"S{number}", "2026-10-15", code, "賣出", 51, "10:30:00")])
        desk.place({"code": code, "side": "買進", "price": "50", "qty": 1000})
    trades, day = ledger.get_trades("台股", query=query), desk.orders()["trading_date"]
    found = [trades["items"], ledger.get_pairs("台股", query=query)["items"], ledger.get_stocks("台股", query=query)["items"], desk.history(day, day, query=query)["orders"]]
    assert [{row["code"] for row in rows} for rows in found] == [codes] * 4
    assert (trades["stock"] is not None) == one


def test_a_us_symbol_is_all_there_is_to_call_a_stock(us_ledger):
    for code in ("MU", "MUX"):
        us_ledger.local_save_trade({"trade_id": code, "trade_date": "2026-11-02", "market": "美股", "code": code, "action": "買進", "trade_info": "10@100", "trade_time": "10:00"})
    found = lambda query: {row["code"] for row in us_ledger.get_trades("美股", query=query)["items"]}
    assert (found("M"), found("mu"), found("MUX")) == ({"MU", "MUX"}, {"MU"}, {"MUX"})
    assert us_ledger.get_trades("美股", query="MU")["stock"]["code"] == "MU" and [item["code"] for item in us_ledger.get_stocks("美股", query="MU")["items"]] == ["MU"]


def test_a_query_naming_one_stock_says_what_the_ledger_holds_whatever_the_dates(ledger):
    stock = ledger.get_trades("台股", query="2330", end="2026-10-14")["stock"]
    assert (stock["code"], stock["qty"]) == ("2330", 1000)


def test_a_trade_filled_twice_the_same_is_marked_repeated(ledger):
    ledger.local_input.import_matched_orders([_fill("B1x", "2026-10-14", "2330", "買進", 100, "10:00:00", 2000)])
    assert {row["trade_id"] for row in ledger.get_trades("台股")["items"] if row["repeated"]} == {"B1", "B1x"}
    [repeated] = [check for check in ledger.get_checks("台股")["checks"] if check["id"] == "repeated"]
    assert repeated["count"] == 1 and len(repeated["trades"]) == 2


@pytest.mark.parametrize("broker, difference, suspects", [
    ("1000", 0, []), ("2,000", -1000, ["S1"]),       # a sell the broker does not have
    ("-1000", 2000, ["B1"]),                         # a buy the broker does not have
    ("3000", -2000, ["S1"]),                         # a sell that was a buy: twice its size
])
def test_reconciliation_names_the_trades_whose_size_explains_the_difference(ledger, broker, difference, suspects):
    answer = ledger.get_reconciliation("台股", "2330", broker)
    assert (answer["ledger_qty"], answer["difference"], answer["suspects"]) == (1000, difference, suspects)


def test_pairs_are_filtered_and_their_figures_are_those_of_the_rows_shown(ledger):
    every = ledger.get_pairs("台股")
    assert [(p["code"], p["direction"]) for p in every["items"]] == [("2317", "空"), ("2317", "多"), ("2330", "")]
    assert (every["figures"]["total_count"], every["figures"]["win_count"], every["figures"]["loss_count"]) == (3, 2, 1)
    assert every["figures"]["cost"] == pytest.approx(sum(p["fee"] + p["tax"] for p in every["items"]))
    count = lambda **filters: len(ledger.get_pairs("台股", **filters)["items"])
    assert [count(kind=kind) for kind in ("normal", "daytrade", "long", "short")] == [1, 2, 1, 1]
    assert (count(result="win"), count(result="loss"), count(query="2330"), count(start="2026-11-01")) == (2, 1, 1, 1)
    short = ledger.get_pairs("台股", kind="short")
    assert short["figures"]["win_rate"] == 0 and short["figures"]["profit_loss_ratio"] is None and short["figures"]["breakeven_rate"] is None
    assert (short["items"][0]["buy_trade_id"], short["items"][0]["sell_trade_id"]) == ("B3", "S3")
    assert (short["items"][0]["sell_time"][:5], short["items"][0]["buy_time"][:5]) == ("09:05", "09:20")


def test_a_pair_says_which_trade_entered_it_and_which_left_it(ledger):
    end = lambda buy, day, time, price: {"buy": buy, "day": day, "time": time, "price": price}
    ends = {(p["trade_type"], p["direction"]): (p["entry"], p["exit"]) for p in ledger.get_pairs("台股")["items"]}
    assert ends == {
        ("當沖", "空"): (end(False, "2026-11-02", "09:05:00", 50), end(True, "2026-11-02", "09:20:00", 53)),
        ("當沖", "多"): (end(True, "2026-10-15", "09:30:00", 50), end(False, "2026-10-15", "11:00:00", 52)),
        ("一般", ""): (end(True, "2026-10-14", "10:00:00", 100), end(False, "2026-10-15", "10:00:00", 110)),
    }


def test_a_stock_sold_short_over_days_was_entered_by_its_sell(us_ledger):
    _us_trade(us_ledger, "S", "2026-11-02", "賣出", 110)
    _us_trade(us_ledger, "B", "2026-11-05", "買進", 100)
    [pair] = us_ledger.get_pairs("美股")["items"]
    assert (pair["trade_type"], pair["direction"], pair["entry_minute"]) == ("一般", "空", None)
    assert (pair["entry"], pair["exit"]) == ({"buy": False, "day": "2026-11-02", "time": "10:00", "price": 110}, {"buy": True, "day": "2026-11-05", "time": "10:00", "price": 100})


def test_the_break_even_figures_are_the_two_sides_of_one_equation(ledger):
    figures = ledger.get_pairs("台股")["figures"]
    payoff, rate = figures["profit_loss_ratio"], figures["win_rate"]
    assert figures["breakeven_rate"] == pytest.approx(1 / (1 + payoff))
    assert figures["required_payoff"] == pytest.approx((1 - rate) / rate)


def test_days_run_their_totals_and_a_day_without_a_pair_has_no_profit(ledger):
    answer = ledger.get_days("台股")
    days = {day["date"]: day for day in answer["days"]}
    assert [day["date"] for day in answer["days"]] == ["2026-11-02", "2026-10-15", "2026-10-14"]
    first, second, third = days["2026-10-14"], days["2026-10-15"], days["2026-11-02"]
    assert (first["profit"], first["pair_count"], first["trade_count"]) == (None, 0, 1)
    assert second["profit"] == pytest.approx(second["normal_profit"] + second["daytrade_profit"]) and second["long_profit"] == second["daytrade_profit"]
    assert third["short_profit"] == third["profit"] < 0 and third["normal_total"] == second["normal_profit"]
    cash = {day: sum(trade["cash"] for trade in ledger.get_trades("台股", start=day, end=day)["items"]) for day in days}
    assert {day: days[day]["settlement"] for day in days} == pytest.approx(cash), "交割款 is the day's trades' 應收付"
    assert third["daytrade_total"] == pytest.approx(second["daytrade_profit"] + third["daytrade_profit"])
    assert {m["month"]: m["profit"] for m in answer["months"]} == {"2026-10": second["profit"], "2026-11": third["profit"]}


def test_a_stock_page_sets_a_kind_beside_its_parts(ledger):
    page = ledger.get_stock("台股", "2317")
    assert [column["kind"] for column in page["columns"]] == ["all", "daytrade", "long", "short"]
    columns = {column["kind"]: column for column in page["columns"]}
    assert columns["all"]["total_profit"] == pytest.approx(columns["long"]["total_profit"] + columns["short"]["total_profit"])
    assert (columns["daytrade"]["buy_amount"], columns["short"]["buy_avg"], columns["short"]["sell_avg"]) == (103000, 53, 50)
    assert [t["trade_id"] for t in ledger.get_stock("台股", "2317", "short")["trades"]] == ["B3", "S3"]
    held = ledger.get_stock("台股", "2330")
    assert held["position"]["qty"] == 1000 and [c["kind"] for c in held["columns"]] == ["all", "normal"]
    assert held["columns"][1]["buy_qty"] == 2000      # what is still held was bought too


def test_the_stock_list_of_a_kind_has_only_stocks_traded_that_way(ledger):
    listed = ledger.get_stocks("台股")
    assert [item["code"] for item in listed["items"]] == ["2330", "2317"] and listed["has_daytrade"]
    assert [item["code"] for item in ledger.get_stocks("台股", "short")["items"]] == ["2317"]


def test_the_overview_of_a_period_starts_at_its_first_day(ledger, monkeypatch):
    monkeypatch.setattr(capital, "market_today", lambda _market, _now=None: "2026-11-03")
    every, month = ledger.get_overview("台股"), ledger.get_overview("台股", "month")
    assert [point["date"] for point in every["curve"]] == ["2026-10-15", "2026-11-02"]
    assert every["curve"][-1]["total"] == pytest.approx(every["figures"]["total_profit"])
    assert every["best"]["code"] == "2330" and every["worst"]["direction"] == "空"
    assert [kind["kind"] for kind in every["kinds"]] == ["normal", "long", "short"]
    assert every["last_trades"]["2330"]["trade_id"] == "S1" and set(every["last_trades"]) == {"2330"}
    assert month["figures"]["total_count"] == 1 and month["best"] is None and month["worst"]["code"] == "2317"


@pytest.mark.parametrize("period, today, start", [
    ("week", "2026-12-23", "2026-12-21"), ("month", "2026-12-23", "2026-12-01"), ("m3", "2026-12-23", "2026-09-23"),
    ("m3", "2026-05-31", "2026-02-28"), ("m3", "2026-03-15", "2025-12-15"), ("all", "2026-12-23", ""),
])
def test_a_periods_first_day(period, today, start):
    assert ledger_days.period_start(period, today) == start


def _us_trade(ledger, trade_id, day, action, price, qty=10):
    ledger.local_save_trade({"trade_id": trade_id, "trade_date": day, "market": "美股", "code": "MU", "action": action,
                             "trade_info": f"{qty}@{price}", "trade_time": "10:00"})


@pytest.fixture()
def us_ledger(tmp_path):
    from service.account.actual_account_service import ActualAccountService

    ledger = ActualAccountService(db_path=tmp_path / "actual.db", config_path=tmp_path / "config.json",
                                  security_master_path=tmp_path / "master.csv", enable_remote_integrations=False)
    yield ledger
    ledger.shutdown()


# Taipei's clock, the period, its first day in New York, New York's date.
US_PERIODS = [
    ("2026-12-28 08:00", "week", "2026-12-21", "2026-12-27"),
    ("2026-12-01 10:00", "month", "2026-11-01", "2026-11-30"),
    ("2026-12-25 10:00", "m3", "2026-09-24", "2026-12-24"),
]


def _clock_at(monkeypatch, taipei):
    """The machine's clock stands at `taipei`."""
    at = datetime.fromisoformat(f"{taipei}+08:00")

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return at.astimezone(tz)

    monkeypatch.setattr(capital, "datetime", Clock)


@pytest.mark.parametrize("taipei, period, start, end", US_PERIODS)
def test_a_us_period_is_counted_from_new_yorks_date_on_every_page(us_ledger, monkeypatch, taipei, period, start, end):
    _us_trade(us_ledger, "B0", "2026-09-01", "買進", 100, 40)
    before = (datetime.fromisoformat(start) - timedelta(days=1)).date().isoformat()
    for trade_id, day in (("out", before), ("first", start), ("last", end)):
        _us_trade(us_ledger, trade_id, day, "賣出", 110)
    _clock_at(monkeypatch, taipei)
    overview, pairs, trades = (us_ledger.get_overview("美股", period), us_ledger.get_pairs("美股", period=period), us_ledger.get_trades("美股", period=period))
    assert [(answer["start"], answer["end"]) for answer in (overview, pairs, trades)] == [(start, end)] * 3
    assert [pair["realized_date"] for pair in pairs["items"]] == [end, start] and ids(trades) == ["last", "first"]
    assert overview["figures"]["total_profit"] == pairs["figures"]["total_profit"]
    if period in overview["realized"]:
        assert overview["realized"][period] == pairs["figures"]["total_profit"]


def test_each_market_counts_from_its_own_today(us_ledger, monkeypatch):
    _clock_at(monkeypatch, "2026-12-01 10:00")
    assert [us_ledger.get_overview(market, "month")["start"] for market in ("台股", "美股")] == ["2026-12-01", "2026-11-01"]


def test_the_dashboard_is_read_again_once_new_yorks_date_changes(us_ledger, monkeypatch):
    _us_trade(us_ledger, "B0", "2026-12-24", "買進", 100, 40)
    _clock_at(monkeypatch, "2026-12-25 12:30")
    first = us_ledger.get_dashboard()
    assert us_ledger.get_dashboard() is first, "nothing changed"
    assert (first["capital"]["美股"]["today"], first["capital"]["美股"]["used_today"]) == ("2026-12-24", 4000)
    _clock_at(monkeypatch, "2026-12-25 13:30")
    after = us_ledger.get_dashboard()["capital"]["美股"]
    assert (after["today"], after["used_today"]) == ("2026-12-25", 0)


def test_a_period_and_dates_of_its_own_are_not_asked_together(ledger):
    asked = ledger.get_pairs("台股", start="2026-11-01")
    assert (asked["start"], asked["end"]) == ("2026-11-01", "")
    with pytest.raises(ValueError):
        ledger.get_pairs("台股", period="month", start="2026-11-01")


def test_checks_find_a_short_close_and_prices_a_day_cannot_hold(ledger):
    ledger.local_input.import_matched_orders([_fill("X1", "2026-11-03", "2454", "賣出", 100, "09:10:00"),
                                             _fill("Y1", "2026-11-03", "2603", "買進", 100, "09:10:00"),
                                             _fill("Y2", "2026-11-03", "2603", "賣出", 124, "09:20:00")])
    checks = {check["id"]: check for check in ledger.get_checks("台股")["checks"]}
    assert [t["trade_id"] for t in checks["short"]["trades"]] == ["X1"]
    assert {t["trade_id"] for t in checks["price"]["trades"]} == {"Y1", "Y2"}
    assert checks["repeated"]["count"] == 0


def test_the_daytrade_analysis_bands_entry_prices_and_names_each_cells_pairs(ledger):
    answer = ledger.get_daytrade_analysis("台股")
    counts = {band["label"]: band["total_count"] for band in answer["entry_price"]}
    assert counts["0~50"] == 2 and sum(counts.values()) == 2      # 多 entered at 50; 空 entered at its sell, 50
    for row in answer["matrix"]["rows"]:
        assert [len(cell) for cell in row["pair_ids"]] == row["counts"]
    assert {i for row in answer["matrix"]["rows"] for cell in row["pair_ids"] for i in cell} == {p["id"] for p in answer["pairs"]}


@pytest.mark.parametrize("read", [
    lambda l: l.get_overview("台股", "year"), lambda l: l.get_trades("台股", kind="long"), lambda l: l.get_trades("台"),
    lambda l: l.get_trades("台股", start="20261015"), lambda l: l.get_pairs("台股", result="draw"), lambda l: l.get_stock("台股", ""),
    lambda l: l.get_stocks("台股", "多"), lambda l: l.get_reconciliation("台股", "2330", "abc"), lambda l: l.get_reconciliation("台股", "2330", "nan"),
])
def test_a_malformed_request_is_refused(ledger, read):
    with pytest.raises(ValueError):
        read(ledger)


def test_the_routes_answer_the_pages_and_a_malformed_request_is_400(ledger):
    from fastapi import APIRouter
    from api.routes.account_routes import _add_ledger_read_routes

    router = APIRouter()
    _add_ledger_read_routes(router, "/api/x", ledger)
    app = FastAPI()
    app.include_router(router)
    with AsgiClient(app) as client:
        for path in ("overview?period=all", "days?", "trades?query=2330&kind=normal", "pairs?kind=short", "stocks?", "stock?code=2330",
                     "checks?", "reconciliation?code=2330&broker_qty=5", "daytrade-analysis?"):
            answer = client.get(f"/api/x/{path}&market=台股")
            assert answer.status_code == 200 and answer.json()["available"], path
        assert client.get("/api/x/trades?market=台股&kind=nope").status_code == 400


def test_stock_names_are_read_once_per_version_of_the_security_master(ledger, monkeypatch):
    from service.platform import atomic_files

    reads = []
    read = atomic_files.read_text_shared
    monkeypatch.setattr(atomic_files, "read_text_shared", lambda *args: (reads.append(1), read(*args))[1])
    assert ledger.read_securities() == {}
    ledger.security_master_path.write_text("code,name\n2330,台積電\n", encoding="utf-8")
    assert ledger.get_overview("台股")["best"]["name"] == "台積電" and len(reads) == 1
    ledger.security_master_path.write_text("code,name\n2330,台積電\n2317,鴻海\n", encoding="utf-8")
    assert ledger.get_stock("台股", "2317")["name"] == "鴻海" and len(reads) == 2
    ledger.security_master_path.write_text("code,name,market\n2317,鴻海,TSE\n6488,環球晶,OTC\n,,\n", encoding="utf-8")
    assert ledger.read_securities() == {"2317": Security("鴻海", "tse"), "6488": Security("環球晶", "otc")}


def test_a_master_that_cannot_be_read_leaves_a_page_without_names_and_fails_the_phones_package(ledger, monkeypatch):
    from service.account import mobile_api
    from service.platform import atomic_files

    ledger.security_master_path.write_text("code,name\n2330,台積電\n", encoding="utf-8")

    def refused(*_args):
        raise PermissionError("held by another program")

    monkeypatch.setattr(atomic_files, "read_text_shared", refused)
    recorded = []
    monkeypatch.setattr(read_service, "record_failure", lambda _log, what, exc: recorded.append((what, str(exc))))
    assert ledger.get_stock("台股", "2330")["name"] == "" and recorded
    with pytest.raises(PermissionError):
        mobile_api.preview(ledger)
