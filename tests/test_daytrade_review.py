"""當沖 (service/account/daytrade_review.py): what a stop would have changed, why a loss was a loss, and how the
trades of a day followed each other -- over days whose every minute is written here."""
from __future__ import annotations

from array import array
from datetime import date, datetime, timedelta, timezone

import pytest

from service.account.accounting_core import AccountingCore
from service.account.daytrade_boards import board_of, boards_answer
from service.account.daytrade_holding import read_held
from service.account.daytrade_markets import Markets, read_asked
from service.account.daytrade_order import order_answer
from service.account.daytrade_path import hits_of, moved_by, range_after, range_held, seen_before, traded_at
from service.account.daytrade_plan import Plan, Simulator
from service.account.daytrade_review import Industry, model_view, settlement_day, settlement_label
from service.account.daytrade_review_service import DaytradeReview, day_before, model_day
from service.account.daytrade_rules import RuleBook, rules_answer
from service.account.daytrade_scope import Scope
from service.account.daytrade_stops import Trade, rounds_by_day
from service.account.daytrade_ticks import DayTicks, rows_of_events
from service.account.trade_day_bars import TradeDayBars
from tests.support.daytrade_days import DAY, bars, clock, count_of, ledger_of, reviewed, tried_of

def test_a_stop_gets_out_at_its_price_charged_as_the_ledger_charges(tmp_path):
    # Bought at 40.00 at 09:00, falls 0.10 a minute, sold at 39.00 at 09:10. Five ticks (0.05 each) under it is 39.75: once that
    # is the best ask, the bid is 39.70.
    path = bars(*(40 - 0.1 * step for step in range(12)))
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 550, 39)], {(DAY, "2317"): path})
    row = answer["stop"]["rows"][4]
    core = AccountingCore()
    from decimal import Decimal
    fee = lambda gross: core.fee_for_order("台股", Decimal(gross))
    assert row["ticks"] == 5 and row["stopped"] == 1 and row["saved"] == 1
    assert row["profit"] == 39700 - fee(39700) - int(39700 * 0.0015) - 40000 - fee(40000)
    assert answer["stop"]["actual"] < row["profit"], "the stop lost less"


def test_a_tried_fill_is_as_many_ticks_worse_as_asked(tmp_path):
    # Bought at 40.00; ahead to 40.50, then down to 39.00. The stop of five ticks, sent at 39.70, is filled at 39.60, and the short opened there
    # is bought back at the close, 39.00, for 39.10.
    from decimal import Decimal
    path, core = bars(40, 40.5, 40.2, 39.9, 39.6, 39.3, 39, 39), AccountingCore()
    asked = lambda slip: reviewed(tmp_path / str(slip), [(DAY, "2317", "多", 540, 40, 546, 39)], {(DAY, "2317"): path}, slip=slip)
    none, two = asked(0), asked(2)
    fee = lambda gross: core.fee_for_order("台股", Decimal(gross))
    whole = lambda bought, sold: sold - fee(sold) - int(sold * 0.0015) - bought - fee(bought)
    row = two["stop"]["rows"][4]
    assert row["profit"] == whole(40000, 39600) < none["stop"]["rows"][4]["profit"] == whole(40000, 39700)
    assert row["reverse"]["close"]["made"] == whole(39100, 39600)
    tried = lambda answer, way: answer["swings"]["sides"][0]["tried"][way]["profit"][4]
    assert tried(two, "stop") == row["profit"] and tried(two, "back") == whole(40000, 39900)
    assert tried(two, "take") == tried(none, "take") == whole(40000, 40250), "an order waiting at its price"
    ways = {way["key"]: way["profit"] for way in two["squeeze"]["until"][-1]["ways"]}
    assert ways["stop"] == whole(40000, 39600) and ways["hold"] == whole(40000, 38900) and ways["add"] == ways["hold"] + whole(39850, 38900)
    assert ways["turn"] == ways["stop"] + whole(39100, 39600)
    assert two["total"] == none["total"], "what was really made stays"


def test_a_stop_is_kept_to_when_it_is_filled_within_its_slip(tmp_path):
    # Three longs at 40.00, a stop of five ticks getting 39.70, each out long after it: at 39.65 after no worse, at 39.65 after
    # 39.40 on the way, and at 39.60.
    days = ["2026-10-13", "2026-10-14", DAY]
    near, back, far = bars(40, 39.75, *[39.7] * 9, 39.65, 39.65), bars(40, 39.75, 39.4, *[39.6] * 8, 39.65, 39.65), bars(40, 39.75, *[39.6] * 11)
    trades = [(day, "2317", "多", 540, 40, 551, out) for day, out in zip(days, (39.65, 39.65, 39.6))]
    paths = {(day, "2317"): path for day, path in zip(days, (near, back, far))}
    asked = lambda slip: reviewed(tmp_path / str(slip), trades, paths, slip=slip)
    kept = lambda answer: {item["discipline"] for item in answer["losses"]["trades"]}
    assert kept(asked(0)) == {"held"}
    two = asked(1)
    ways = [item["discipline"] for item in sorted(two["losses"]["trades"], key=lambda item: item["id"])]
    assert ways == ["kept", "held", "held"], "coming back from further is not keeping to it"
    assert [figure["count"] for figure in next(item for item in two["relations"] if item["key"] == "stop")["figures"]] == [2, 1]
    assert count_of(asked(2)["losses"]["discipline"]) == {"held": 1, "kept": 2}
    core = AccountingCore()
    rows = [Trade(pair, paths[(pair["realized_date"], "2317")]) for pair in ledger_of(tmp_path / "rules", *trades).get_realized(None, trade_type="當沖")]
    simulator = lambda slip: Simulator(core, rows, rounds_by_day(rows), {}, tried_of(core, rows, slip), {})
    asked_of = lambda slip, plan: sorted(by for by, _change in simulator(slip).broken(Plan.read(plan)).values())
    assert (len(asked_of(0, {"on": "stop"})), len(asked_of(1, {"on": "stop"})), len(asked_of(2, {"on": "stop"}))) == (3, 2, 1)
    assert asked_of(2, {"on": "stop,cut", "cut": "5"}) == [["cut"], ["cut"], ["stop"]], "the other rules still count"


def test_a_minute_that_opened_beyond_the_stop_gets_out_at_its_open(tmp_path):
    path = [(540, 40, 40, 40, 40), (541, 39, 39.2, 38.8, 39), (542, 39, 39, 39, 39)]
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 542, 39)], {(DAY, "2317"): path})
    assert answer["stop"]["rows"][4]["change"] == 0, "out at 39.00, where it was sold anyway"


def test_a_short_is_stopped_above_its_entry(tmp_path):
    path = bars(*(40 + 0.1 * step for step in range(12)))
    answer = reviewed(tmp_path, [(DAY, "2317", "空", 540, 40, 550, 41)], {(DAY, "2317"): path})
    assert answer["stop"]["rows"][4]["saved"] == 1


def test_a_stop_that_would_have_cut_a_winner_is_counted_against_it(tmp_path):
    path = bars(40, 39.7, 40.2, 40.8, 41, 41)
    row = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 545, 41)], {(DAY, "2317"): path})["stop"]["rows"][4]
    assert (row["hurt"], row["wins_lost"], row["saved"]) == (1, 1, 0) and row["change"] < 0
    assert row["by_actual"]["win"]["count"] == 1 and row["by_actual"]["win"]["change"] == row["change"] and row["by_actual"]["loss"]["count"] == 0


def test_what_happened_inside_the_entry_minute_is_not_called_a_stop(tmp_path):
    # The entry minute ranged 39..40.5 but closed at 40.2: whether 39 came before the buy is not known.
    path = [(540, 40, 40.5, 39, 40.2), (541, 40.2, 40.4, 40.1, 40.3), (542, 40.3, 40.3, 40.3, 40.3)]
    assert reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 542, 40.3)], {(DAY, "2317"): path})["stop"]["rows"][4]["stopped"] == 0


def test_turning_at_the_stop_makes_what_the_other_side_made_from_there(tmp_path):
    # A long from 40.00, stopped at 39.70 in 09:03, really sold at 39.00 at 09:10; the day closes at 38.00.
    path = bars(*(40 - 0.1 * step for step in range(12)), 38)
    stop = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 550, 39)], {(DAY, "2317"): path})["stop"]
    row, core = stop["rows"][4], AccountingCore()
    from decimal import Decimal
    fee = lambda gross: core.fee_for_order("台股", Decimal(gross))
    short = lambda out: 39700 - fee(39700) - int(39700 * 0.0015) - out - fee(out)
    made = {end: item["made"] for end, item in row["reverse"].items()}
    assert made == {"exit": short(39000), "close": short(38000), "stop": short(38000), "flip": short(38000)}
    assert row["reverse"]["exit"]["profit"] == row["profit"] + short(39000)
    assert row["reverse"]["exit"]["by_actual"] == {"loss": {"count": 1, "made": short(39000)}, "win": {"count": 0, "made": 0}}


def test_a_turned_holding_is_stopped_or_turned_again(tmp_path):
    # Down through the long's stop, then up through the short's and on to 41.
    path = bars(40, 39.7, 39.9, 40.2, 40.6, 41, 41)
    row = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 546, 41)], {(DAY, "2317"): path})["stop"]["rows"][4]
    assert {end: item["count"] for end, item in row["reverse"].items()} == {"exit": 1, "close": 1, "stop": 1, "flip": 2}
    assert row["reverse"]["exit"]["made"] < row["reverse"]["stop"]["made"] < 0 < row["reverse"]["flip"]["made"]


def test_the_low_of_the_stops_own_minute_does_not_stop_the_turned_side(tmp_path):
    # 09:01 opened at 40.40 before it fell to 39.70: the high came before the turn, so it is not held against it.
    path = [(540, 40, 40.4, 40, 40.4), (541, 40.4, 40.4, 39.7, 39.7), (542, 39.7, 39.7, 39.5, 39.5), (543, 39.5, 39.5, 39.5, 39.5)]
    row = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 543, 39.5)], {(DAY, "2317"): path})["stop"]["rows"][4]
    assert row["reverse"]["stop"]["made"] == row["reverse"]["close"]["made"]


def test_a_stop_in_the_exits_own_minute_leaves_nothing_to_turn_in_before_it(tmp_path):
    path = [(540, 40, 40, 40, 40), (541, 39, 39, 39, 39), (542, 39, 39, 38, 38)]
    row = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 541, 39)], {(DAY, "2317"): path})["stop"]["rows"][4]
    assert (row["stopped"], row["reverse"]["exit"]["pairs"], row["reverse"]["close"]["pairs"]) == (1, 0, 1)


def machine(tmp_path, trades, stocks, market=None):
    rows = [Trade(pair, stocks.get((pair["realized_date"], pair["code"]), [])) for pair in ledger_of(tmp_path, *trades).get_realized(None, trade_type="當沖")]
    days, market, core = rounds_by_day(rows), market or {}, AccountingCore()
    markets = Markets(rows, days, market)
    return Simulator(core, rows, days, market, tried_of(core, rows), markets.traits), markets


def test_changed_habits_say_what_they_add_and_what_they_cost(tmp_path):
    # 2317 falls through its stop and stays down; 2603 falls through it and comes back; 2330 is entered after both.
    down, back = bars(40, 39.9, 39.7, 39.5, 39, 38, 38), bars(40, 39.7, 39.5, 40, 41, 42, 42)
    trades = [(DAY, "2317", "多", 540, 40, 545, 38), (DAY, "2603", "多", 540, 40, 545, 42), (DAY, "2609", "空", 546, 40, 547, 39)]
    simulator, _markets = machine(tmp_path, trades, {(DAY, "2317"): down, (DAY, "2603"): back})
    asked = lambda **values: simulator.answer(Plan.read({key: str(value) for key, value in values.items()}))
    same = asked(on="none")
    assert (same["result"]["net"], same["result"]["count"], same["trades"]) == (0, 3, []), "nothing switched on changes nothing"
    stop = asked(on="stop", stop=5)
    assert stop["result"]["less_lost"] > 0 > stop["result"]["less_won"] and stop["result"]["gain"] + stop["result"]["cost"] == stop["result"]["net"]
    assert stop["result"]["profit"] == stop["actual"]["profit"] + stop["result"]["net"] and stop["alone"]["stop"]["net"] == stop["result"]["net"]
    assert next(item for item in stop["values"]["stop"] if item["value"] == 5)["net"] == stop["result"]["net"]
    # The third trade follows one loss as it was; with the stop on, both before it are losses.
    assert asked(on="losses", losses=2)["result"]["count"] == 3 and asked(on="losses,stop", losses=2)["result"]["count"] == 2
    assert asked(on="rounds", rounds=2)["result"]["count"] == 2
    assert asked(on="no_long", no_long="none")["result"]["net"] == 0 and asked(on="no_long", no_long="always")["result"]["count"] == 1
    assert {key for item in asked(on="take", take=1)["trades"] for key in item["by"]} == {"take"} and asked(on="trail", trail=30)["alone"]["trail"]["net"] == asked(on="trail", trail=30)["result"]["net"]
    assert asked(on="back", back=30)["result"]["net"] == 0 and Plan.read({"on": "back", "back": "2"}).back == 2
    for wrong in ({"stop": "31"}, {"on": "sleep"}, {"bands": "14:00"}, {"amount": "150000"}):
        with pytest.raises(ValueError):
            Plan.read(wrong)


def test_a_plan_is_named_as_it_is_read():
    for asked in ({}, {"on": "stop,avoid", "stop": "7", "avoid": "side.long+weekday.0,index.weak", "no_long": "none"}):
        plan = Plan.read(asked)
        assert Plan.read(plan.named()) == plan
    assert (plan.named()["on"], plan.named()["avoid"], plan.named()["no_long"], Plan().named()["on"]) == ("avoid,stop", "index.weak,side.long+weekday.0", "none", "none")


def test_a_plan_over_some_days_and_without_the_pairs_that_carry_it(tmp_path):
    other = "2026-10-14"
    down = bars(40, 39.9, 39.7, 39.5, 39, 38, 38)
    trades = [(other, "2317", "多", 540, 40, 545, 38), (DAY, "2317", "多", 540, 40, 545, 38), (DAY, "2603", "多", 540, 40, 545, 39)]
    simulator, _markets = machine(tmp_path, trades, {(other, "2317"): down, (DAY, "2317"): down, (DAY, "2603"): bars(40, 39.9, 39.7, 39.5, 39.2, 39, 39)})
    plan = Plan.read({"on": "stop"})
    every = simulator.answer(plan)
    assert every["outside"] is None and every["alone"]["stop"]["outside"] is None
    assert [item["rest"] for item in every["trades"]][-1] == 0 and every["trades"][0]["rest"] == every["result"]["net"] - every["trades"][0]["change"]
    scope, rest = Scope.read({"on": "stop", "start": DAY, "end": DAY})
    day = simulator.answer(Plan.read(rest), scope)
    assert (day["actual"]["count"], day["actual"]["days"], day["outside"]["count"], day["dates"]) == (2, 1, 1, [DAY])
    assert day["result"]["net"] + day["outside"]["net"] == pytest.approx(every["result"]["net"], abs=1)
    assert day["alone"]["stop"]["outside"] == day["outside"]["net"] == day["values"]["stop"][4]["outside"]
    row = next(trade.row for trade in simulator.trades if (trade.date, trade.code) == (DAY, "2317"))
    left = simulator.answer(plan, Scope.read({"start": DAY, "without": f"{row['buy_trade_id']}|{row['sell_trade_id']}"})[0])
    assert (left["actual"]["count"], len(left["trades"])) == (1, 1) and left["trades"][0]["id"] != row["id"]
    assert simulator.answer(plan, Scope("2026-11-01", "2026-10-01"))["actual"]["count"] == simulator.answer(plan, Scope(side="short"))["actual"]["count"] == 0
    with pytest.raises(ValueError):
        Scope.read({"start": "yesterday"})
    with pytest.raises(ValueError):
        Scope.read({"scope": "up"})


def test_turning_at_the_stop_adds_the_other_side_to_the_stop(tmp_path):
    # 2317 goes on falling after its stop, 2603 comes back: the other side wins in one and loses in the other.
    down, back = bars(40, 39.9, 39.7, 39.5, 39, 38, 38), bars(40, 39.7, 39.5, 40, 41, 42, 42)
    trades = [(DAY, "2317", "多", 540, 40, 545, 38), (DAY, "2603", "多", 540, 40, 545, 42)]
    simulator, _markets = machine(tmp_path, trades, {(DAY, "2317"): down, (DAY, "2603"): back})
    asked = lambda **values: simulator.answer(Plan.read({key: str(value) for key, value in values.items()}))
    stop, turned = asked(on="stop"), asked(on="stop,turn", turn="close")
    other = turned["other_side"]
    assert (other["count"], other["wins"]) == (2, 1)
    assert turned["result"]["net"] - stop["result"]["net"] == pytest.approx(other["made"], abs=1)
    assert turned["alone"]["turn"]["net"] == turned["result"]["net"] == turned["turns"][4]["net"]
    assert all(item["by"] == ["stop", "turn"] for item in turned["trades"])
    with pytest.raises(ValueError):
        Plan.read({"turn": "exit"})


def test_what_a_pair_went_through_against_how_it_ended(tmp_path):
    # Bought at the ask of 40.00: the bid is 39.95 from the start, so 39.95 is not yet a loss on the way and 39.90 is.
    days = ["2026-10-12", "2026-10-13", "2026-10-14", DAY]
    clean, dipped, ahead, never = bars(40, 39.95, 40.5, 41, 41), bars(40, 39.9, 40.5, 41, 41), bars(40, 41, 40, 39, 39), bars(40, 39.9, 39.5, 39, 39)
    trades = [(day, "2317", "多", 540, 40, 543, out) for day, out in zip(days, (41, 41, 39, 39))] + [(DAY, "2603", "空", 540, 40, 543, 39)]
    answer = reviewed(tmp_path, trades, {**dict(zip(((day, "2317") for day in days), (clean, dipped, ahead, never))), (DAY, "2603"): bars(40, 40.05, 39.5, 39, 39)})["swings"]
    every, long, short = answer["sides"]
    assert answer["unseen"] == 0
    assert [end["count"] for end in long["ends"]] == [1, 1, 1, 0, 1] and [end["count"] for end in short["ends"]] == [1, 0, 0, 0, 0]
    assert [end["share"] for end in every["ends"]] == [pytest.approx(2 / 3), pytest.approx(1 / 3), 0.5, None, 0.5]
    ways = {way["key"]: way for way in every["ways"]}
    assert (ways["clean"]["count"], ways["clean"]["win_rate"], ways["clean"]["profit_loss_ratio"]) == (2, 1, None)
    assert (ways["dipped"]["count"], ways["dipped"]["wins"]) == (3, 1) and ways["behind"]["win_rate"] == 0
    assert ways["dipped"]["profit_loss_ratio"] == pytest.approx(ways["dipped"]["avg_win"] / -ways["dipped"]["avg_loss"])
    assert [depth["count"] for depth in long["depths"]] == [1, 1, 0, 0, 2, 0], "39.00 is twenty of 0.05 under 40.00"
    assert long["ends"][0]["reached"] < 0 < long["ends"][2]["reached"]
    # The third was 1.00 ahead and came back to 40.00: left there it loses its costs, not another 1.00.
    first_ahead = long["ends"][2]
    back = first_ahead["tried"]["back"]
    assert (back["count"][4], back["count"][29], back["wins"][4]) == (1, 0, 0)
    assert back["change"][4] > 0 > back["profit"][4] > first_ahead["profit"] and back["profit"][29] == first_ahead["profit"]
    for way, tried in every["tried"].items():
        assert tried["change"] == [sum(end["tried"][way]["change"][at] for end in every["ends"]) for at in range(len(tried["change"]))], way
    assert long["ends"][4]["tried"]["longer"]["count"] == [0] * len(long["tried"]["longer"]["count"]), "only a winner is held on"


def test_a_pair_is_left_at_its_entry_once_it_was_ahead(tmp_path):
    core, ledger = AccountingCore(), ledger_of(tmp_path, (DAY, "2317", "多", 540, 40, 545, 39))
    back = lambda *path: hits_of(core, Trade(ledger.get_realized(None, trade_type="當沖")[0], list(path))).back.get(5)
    flat, last = (540, 40, 40, 40, 40), (545, 39, 39, 39, 39)
    assert back(flat, (541, 40, 40.25, 40, 40.2), (542, 40.2, 40.2, 39.9, 39.9), last) == (542, 40), "ahead in one minute, back in the next"
    assert back(flat, (541, 40, 40.2, 40, 40.2), (542, 40.2, 40.2, 39.9, 39.9), last) is None, "only four ticks ahead"
    assert back(flat, (541, 40, 40.25, 40, 40.2), (542, 39.5, 39.6, 39.4, 39.5), last) == (542, 39.5), "opened beyond the entry"
    assert back(flat, (541, 40, 40.25, 39.8, 40.1), (542, 40.1, 40.2, 40.05, 40.1), last) is None, "which came first inside a minute is not known"
    assert back(flat, (541, 40, 40.25, 39.8, 39.9), last) == (541, 40), "its close says it came back"


def test_a_pair_is_left_at_a_profit_or_on_its_way_back_from_its_best(tmp_path):
    core = AccountingCore()
    of = lambda side, *path: hits_of(core, Trade(ledger_of(tmp_path / side, (DAY, "2317", side, 540, 40, 545, 39)).get_realized(None, trade_type="當沖")[0], list(path)))
    flat, last = (540, 40, 40, 40, 40), (545, 40.4, 40.4, 40.4, 40.4)
    up = of("多", flat, (541, 40, 40.3, 40, 40.3), (542, 40.3, 40.6, 40.3, 40.5), (543, 40.5, 40.5, 40.2, 40.3), last)
    assert (up.take[5], up.take[11], up.take.get(12)) == ((541, 40.25), (542, 40.55), None), "40.60 was only touched: who waits there is behind others"
    assert up.trail[5] == (543, 40.35), "five ticks under 40.60"
    assert up.trail.get(12) is None and up.trail.get(13) is None, "never twelve back"
    assert of("多", flat, (541, 40.5, 40.6, 40.4, 40.5), last).take[5] == (541, 40.5), "opened beyond it"
    assert of("多", flat, (541, 40, 40.5, 40, 40.3), (542, 40.3, 40.3, 40.3, 40.3), last).trail.get(5) is None, "40.25 before or after the best is not known"
    assert of("多", flat, (541, 40, 40.5, 40, 40.2), last).trail[5] == (541, 40.25), "its close says it fell back"
    down = of("空", flat, (541, 40, 40, 39.5, 39.5), (542, 39.5, 39.8, 39.5, 39.8), last)
    assert (down.take[9], down.trail[5]) == ((541, 39.55), (542, 39.75))


def prints(*rows):
    """A day print by print: (seconds after 09:00, price, side, bid, ask)."""
    return DayTicks.of([[32400 + second, price, 1, side, *book] for second, price, side, *book in rows], "stock")


def test_print_by_print_the_order_inside_a_minute_is_known(tmp_path):
    core = AccountingCore()
    path = bars(40, 40.3, 39.6, 39.6, 39.6)
    row = ledger_of(tmp_path, (DAY, "2317", "多", 540, 40, 543, 39.6)).get_realized(None, trade_type="當沖")[0]
    # Bought at the ask of 40.00 at 09:00:05. 40.25 trades at 09:01:10 and is the best bid at 09:01:15; the bid goes through 40.00 at 09:01:20; and at 09:01:30
    # the fifth price under the entry, 39.75, is the best ask: the bid, 39.70, is what a stop gets.
    day = prints((1, 39.95, -1), (5, 40, 1), (70, 40.25, 1), (75, 40.25, -1), (80, 40, -1), (85, 39.75, -1), (90, 39.75, 1), (95, 39.65, -1), (190, 39.6, -1), (300, 39.55, -1))
    trade = Trade(row, path, day)
    assert (trade.start, trade.over) == (pytest.approx(540 + 5 / 60), pytest.approx(540 + 190 / 60)), "its fills are where it traded at their prices"
    hits = hits_of(core, trade)
    assert hits.take[5] == (pytest.approx(540 + 75 / 60), 40.25), "sold once the price was bought up"
    touched = hits_of(core, Trade(row, path, prints((5, 40, 1), (70, 40.25, 1), (80, 40, -1), (190, 39.6, -1), (200, 39.6, -1))))
    assert touched.take.get(5) is None and touched.back[5][1] == 40, "touched is not sold, but it was ahead"
    assert hits.trail[5] == (pytest.approx(540 + 80 / 60), 40) and hits.back[5] == hits.trail[5]
    assert hits.stop[5] == (pytest.approx(540 + 90 / 60), 39.7), "39.75 trading at the bid was not yet the stop"
    assert hits.stop[6] == (pytest.approx(540 + 95 / 60), 39.65)
    # What it stood at on the way, before the entry and after the exit is read from the prints too.
    assert (min(range_held(trade)), max(range_held(trade))) == (39.6, 40.25) and [price for _when, price in seen_before(trade)] == [39.95]
    assert moved_by(trade) == 0 and range_after(trade, trade.over) == (array("d", [545]), [39.55], [39.55]) and traded_at(trade, 541.3) == 40.25
    # The book, where it is held, says so without a print.
    book = prints((5, 40, 1, 39.95, 40), (60, 0, 0, 39.5, 39.75), (190, 39.6, -1, 39.6, 39.65), (200, 39.6, -1, 39.6, 39.65))
    assert hits_of(core, Trade(row, path, book)).stop[5] == (541, 39.5), "a bid further away is what is got"


def test_a_day_recorded_here_is_read_as_prints_and_its_book():
    at = lambda second: (int(datetime(2026, 10, 15, 1, tzinfo=timezone.utc).timestamp()) + second) * 10**9
    trade = lambda second, price, side, **more: {"exchange_ts_ns": at(second), "payload": {"kind": "trade", "price": price, "volume": 2, "side": side, **more}}
    book = lambda second, bid, ask: {"exchange_ts_ns": at(second), "payload": {"kind": "order_book", "bids": [{"price": bid, "volume": 1}], "asks": [{"price": ask, "volume": 1}]}}
    rows = list(rows_of_events([trade(-5, 400000, 1, simtrade=True), trade(0, 400000, 1), book(1, 399500, 400000), book(2, 399500, 400000), trade(3, 399500, -1), book(4, 400000, 399000),
                                trade(5, 399500, -1, after_hours=True)]))
    assert rows == [[32400, 40, 2, 1, 0, 0], [32401, 0, 0, 0, 39.95, 40], [32403, 39.95, 2, -1, 39.95, 40]]


def test_the_day_ends_with_the_delayed_closing_match_not_with_the_after_hours_one():
    day = DayTicks.of([[12 * 3600, 73.1, 5, 1], [13 * 3600 + 33 * 60, 72.7, 2, -1], [14 * 3600 + 30 * 60, 72.7, 9, 0], [14 * 3600 + 30 * 60, 99, 9, 0]], "stock")
    assert (day.last[-1], day.at[-1]) == (72.7, 813), "4951 on 2026-12-15 closed at 72.70, at 13:33"


def test_prints_filled_in_after_an_outage_are_put_where_they_traded():
    """2026-11-06, 1802: the broker's history filled 10:29 to 12:33 in behind the close, and 12:33's price stood as the last."""
    at = lambda clock: int(datetime.fromisoformat(f"2026-11-06T{clock}+08:00").timestamp()) * 10**9
    trade = lambda clock, price, side, **event: {"exchange_ts_ns": at(clock), "payload": {"kind": "trade", "price": price, "volume": 1, "side": side}, **event}
    book = lambda clock, bid, ask: {"exchange_ts_ns": at(clock), "payload": {"kind": "order_book", "bids": [{"price": bid, "volume": 1}], "asks": [{"price": ask, "volume": 1}]}}
    filled = {"flags": {"backfill": True}}
    rows = list(rows_of_events([book("10:28:00", 565000, 566000), trade("10:28:01", 566000, 1), book("12:40:00", 565000, 566000), trade("13:30:00", 578000, 1),
                                trade("10:29:07", 570000, 1, **filled), trade("12:33:37", 579000, -1, **filled)]))
    assert [row[0] for row in rows] == sorted(row[0] for row in rows)
    assert [len(row) for row in rows] == [6, 6, 4, 4, 6, 6], "a print filled in has no book of its own time, and the book after it is told again"
    day = DayTicks.of(rows, "stock")
    assert day.last[-1] == 57.8 and day.last[day.index(12 * 60)] == 57
    assert (day.bid[day.index(12 * 60)], day.ask[day.index(12 * 60)]) == (56.9, 57), "bought at the ask, not in 10:28's book"
    assert (day.bid[day.index(12 * 60 + 41)], day.ask[day.index(12 * 60 + 41)]) == (56.5, 56.6)


def test_what_the_day_looked_like_when_a_pair_was_entered():
    row = lambda side, entry, price, profit, number: {"id": number, "realized_date": DAY, "code": "2317", "name": "", "direction": side, "buy_time": clock(entry), "sell_time": clock(entry + 5),
                                                      "buy_price": price, "sell_price": price, "qty": 1000, "profit": profit}
    long = lambda entry, price, profit, number: Trade(row("多", entry, price, profit, number), bars(100, 101))
    index, industry = bars(202, 202, 203, 203), bars(50, 49, 49, 49)
    board = lambda trade, market=(index, 200): board_of(trade, {"market": market, "industry": (industry, 50), "stock": (trade.bars, 100)})
    first = board(long(542, 104, 300, 1))
    assert first.moved["entry"] == {"market": pytest.approx(0.01), "industry": pytest.approx(-0.02), "stock": pytest.approx(0.04)}, "the minute before the entry; the stock at the price paid"
    assert first.moved["close"]["market"] == pytest.approx(0.015) and first.traits("entry") == {"market": "5", "industry": "1", "stock": "5", "kind": "漲跌漲", "time": "09:00~09:10", "market_shape": "11", "industry_shape": "0-1", "stock_shape": "01"}
    boards = [first, board(long(542, 100.5, -100, 2)), board(long(610, 104, -200, 3), ([], None))]
    every = boards_answer(boards, {})
    assert (every["count"], every["unknown"], every["no_industry"], every["sides"][0]["typical"]["stock"], every["sides"][1]["count"]) == (3, 1, 0, pytest.approx(0.04), 0)
    assert [(kind["label"], kind["count"]) for kind in every["kinds"][:3]] == [("大盤漲、產業跌、個股漲", 1), ("大盤漲、產業跌、個股平", 1), ("大盤漲、產業漲、個股漲", 0)] and len(every["kinds"]) == 27
    assert (every["kinds"][0]["long"], every["kinds"][0]["short"]) == ({"count": 1, "wins": 1, "profit": 300}, {"count": 0, "wins": 0, "profit": 0})
    stock = {value["key"]: value for value in every["moves"][2]["values"]}
    assert (stock["3"]["label"], stock["3"]["count"], stock["5"]["count"], stock["5"]["win_rate"]) == ("平盤 ±1%", 1, 2, 0.5) and stock["5"]["share"] == pytest.approx(2 / 3)
    # 大盤 at 202 a minute after its open, 203 at the close; the industry at 50 and 49; the stock opened at 100 and closed at 101.
    shape = {value["key"]: value for value in every["shapes"][0]["values"]}
    assert (shape["11"]["label"], shape["11"]["count"], shape["10"]["label"], shape["-1-1"]["label"], len(shape)) == ("開高走高", 2, "開高後平盤", "開低走低", 9)
    assert boards_answer(boards, {"stock_shape": "01"})["count"] == 3 and boards_answer(boards, {"market_shape": "11"})["count"] == 2
    like = boards_answer(boards, {"time": "09:00~09:10", "stock": "5"})
    assert (like["count"], [value["count"] for value in like["times"] if value["count"]]) == (1, [1, 1]), "a trait's own values stay to be chosen"
    assert [row["label"] for row in every["grids"]["market"]] == ["09:00~09:10"] and every["grids"]["market"][0]["cells"][5]["count"] == 2
    for wrong in ({"stock": "9"}, {"kind": "漲漲"}, {"mood": "1"}):
        with pytest.raises(ValueError):
            boards_answer(boards, wrong)
    with pytest.raises(ValueError):
        boards_answer(boards, {}, "noon")
    assert day_before("2026-10-12") == "2026-10-08", "over a weekend and a holiday"


def test_the_first_the_second_and_the_third_trade_of_a_day(tmp_path):
    days = ["2026-10-13", "2026-10-14", DAY, "2026-10-16"]
    trades = [
        (days[0], "2317", "多", 540, 40, 545, 39), (days[0], "2317", "空", 546, 39, 550, 38),      # squeezed, turned and won
        (days[1], "2317", "多", 540, 40, 545, 41), (days[1], "2603", "多", 550, 40, 555, 41),      # won twice
        (days[2], "2317", "多", 540, 40, 545, 39), (days[2], "2317", "多", 550, 40, 555, 39), (days[2], "2603", "空", 560, 40, 565, 41),   # lost three
        (days[3], "2317", "多", 540, 40, 560, 39), (days[3], "2603", "多", 550, 40, 555, 41),      # the second before the first was over
    ]
    rows = [Trade(pair, []) for pair in ledger_of(tmp_path, *trades).get_realized(None, trade_type="當沖")]
    answer = order_answer(rounds_by_day(rows))
    assert [(place["count"], place["wins"]) for place in answer["places"]] == [(4, 1), (4, 3), (1, 0), (0, 0)]
    after = {item["path"]: item for item in answer["after"]}
    assert (after["W"]["count"], after["W"]["wins"], after["L"]["count"], after["L"]["wins"], after["LL"]["count"], after["LL"]["wins"]) == (1, 1, 2, 1, 1, 0), "the fourth day's second did not follow a result"
    assert after["L"]["stopped"] == 1 and after["L"]["whole"] == after["L"]["profit"] + sum(row.profit for row in rows if row.date in (days[0], days[2]) and row.entry == 540)
    lost = {item["key"]: item for item in answer["lost_next"]}
    assert (lost["turned"]["count"], lost["turned"]["wins"], len(lost["turned"]["won"]["pair_ids"]), lost["same"]["count"], lost["same"]["wins"], lost["other"]["count"]) == (1, 1, 2, 1, 0, 0)
    paths = {path["path"]: path["days"] for path in answer["paths"]}
    assert (paths["WW"], paths["LW"], paths["LL"], paths["LLL"], paths["WWW"]) == (1, 1, 1, 1, 0)


def test_the_days_like_this_one(tmp_path):
    other = "2026-10-14"
    trades = [(DAY, "2317", "多", 543, 41, 546, 43), (other, "2317", "多", 543, 39, 546, 37), (other, "2603", "空", 543, 40, 546, 41)]
    paths = {(DAY, "2317"): bars(40, 40.5, 41, 41, 42, 43, 43), (other, "2317"): bars(40, 39.5, 39, 39, 38, 37, 37)}
    _simulator, markets = machine(tmp_path, trades, paths, {DAY: bars(100, 101, 101, 101, 102), other: bars(100, 99, 99, 99, 98)})
    every = markets.answer({})
    assert (every["result"]["count"], every["result"]["wins"]) == (2, 1), "without a path nothing is known of its market"
    traits = lambda answer: {trait["key"]: {value["key"]: value for value in trait["values"]} for trait in answer["traits"]}
    assert (traits(every)["stock"]["strong"]["won_share"], traits(every)["stock"]["weak"]["lost_share"]) == (1, 1)
    assert every["paths"]["market"]["won"]["count"] == every["paths"]["market"]["lost"]["count"] == 1
    like = markets.answer(read_asked({"index": "weak"}))
    assert like["result"]["wins"] == 0 and like["result"]["count"] == 1
    assert traits(like)["index"]["strong"]["count"] == 1, "another choice of the same trait shows what it would give"
    assert traits(like)["stock"]["strong"]["count"] == 0
    with pytest.raises(ValueError):
        read_asked({"index": "purple"})


def test_a_winner_held_on_and_a_pair_still_losing_closed(tmp_path):
    # A winner sold at 41 in 09:02 that went to 43 and closed at 40; and a long under water from its second minute.
    up, down = [(540, 40, 40, 40, 40), (541, 40, 41, 40, 41), (542, 41, 41, 41, 41), (543, 41, 43, 41, 42), (545, 42, 42, 40, 40)], bars(40, 39.9, 39.8, 39.5, 39, 38, 38)
    answer = reviewed(tmp_path, [("2026-10-14", "2317", "多", 540, 40, 542, 41), (DAY, "2317", "多", 540, 40, 546, 38)], {("2026-10-14", "2317"): up, (DAY, "2317"): down})["holding"]
    long_side, short_side = answer["longer"]["sides"]
    one, three = long_side["rows"][:2]
    assert (long_side["count"], short_side["count"], one["minutes"], three["minutes"]) == (1, 0, 1, 3)
    assert one["best"] > one["profit"] > long_side["actual"] == one["worst"], "42 a minute later, 43 on the way"
    assert three["profit"] == three["worst"] < 0 and three["best"] == one["best"] and three["turned"] == 1
    assert long_side["rows"][-1]["profit"] == three["profit"], "the close is the last step"
    every, short, _middle, long, start, later = answer["cut"]
    assert (start["count"], later["count"], [kind["count"] for kind in answer["lost"]["kinds"]]) == (1, 0, [1, 0, 0])
    assert (every["count"], short["count"], long["count"], long["ways"]["any"][0]["count"]) == (2, 2, 0, 0)
    assert [row["count"] for row in every["ways"]["any"][:4]] == [2, 1, 1, 0], "leaving in any case takes the winner out too"
    assert every["ways"]["any"][0]["by_actual"]["win"]["change"] <= 0 and every["ways"]["any"][0]["first_half"] + every["ways"]["any"][0]["second_half"] == every["ways"]["any"][0]["change"]
    cut = every["ways"]["losing"]
    assert [row["count"] for row in cut[:4]] == [1, 1, 1, 0], "nothing to cut once it is out"
    assert cut[0]["change"] > cut[1]["change"] > 0 and cut[0]["by_actual"]["loss"]["count"] == 1


def test_a_pair_is_left_once_it_has_been_under_water_that_long(tmp_path):
    # Bought at 40.00. The first is ahead, sinks at 09:03 for two minutes, comes back, sinks again at 09:06 and stays there;
    # the second sinks at once and comes back to win; the third never moves and loses its costs.
    days = ["2026-10-13", "2026-10-14", DAY]
    later, back, still = bars(40, 41, 41, 39.5, 39.5, 40, 39, 38, 37, 36, 35), bars(40, 39.5, 39.5, 39.5, 39.5, 40, 42, 42), bars(40, 40, 40, 40)
    answer = reviewed(tmp_path, [(days[0], "2317", "多", 540, 40, 550, 35), (days[1], "2317", "多", 540, 40, 547, 42), (days[2], "2317", "多", 540, 40, 543, 40)],
                      {(days[0], "2317"): later, (days[1], "2317"): back, (days[2], "2317"): still})["holding"]
    assert [(kind["key"], kind["count"], kind["after"]) for kind in answer["lost"]["kinds"]] == [("start", 0, None), ("later", 1, 3), ("still", 1, None)]
    groups = {group["key"]: group for group in answer["cut"]}
    assert (groups["start"]["count"], groups["start"]["wins"], groups["later"]["count"], groups["later"]["wins"]) == (1, 1, 1, 0), "a winner can have started under water"
    one, three, five = groups["all"]["ways"]["under"][:3]
    assert (one["count"], three["count"], five["count"]) == (2, 2, 0)
    assert one["by_actual"]["loss"]["change"] > three["by_actual"]["loss"]["change"] > 0, "out at 39.5 in the first dip, or at 36 in the one that lasted"
    assert three["by_actual"]["win"]["change"] < 0


def test_an_entry_is_told_by_what_came_before_it_and_judged_by_what_came_after(tmp_path):
    # 大盤 up 1% and the stock up 5% by 09:05; bought at 42 there, sold at 43 -- and it closed at 40.
    index, stock = bars(*(100 + 0.2 * step for step in range(8))), bars(40, 40.5, 41, 41.5, 42, 42, 43, 40)
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 545, 42, 546, 43)], {(DAY, "2317"): stock}, indexes={(DAY, "TAIEX"): index})["entries"]
    long, short = answer["sides"]
    assert (long["count"], short["count"], long["before_cost"]) == (1, 0, 1000)
    day = long["windows"]["day"]
    assert day["cells"][0][0]["count"] == 1 and day["count"] == 1
    assert long["after"][-1]["move"] == pytest.approx(40 / 42 - 1) and long["after"][-1]["right"] == 0, "sold well, entered badly"
    assert long["after"][0]["count"] == 0 and long["path"] == [], "nothing is said of minutes the session did not have"


def test_the_entrys_own_minute_is_not_what_came_before_it(tmp_path):
    index, stock = bars(100, 100, 100, 100), [(540, 40, 40, 40, 40), (541, 40, 40, 40, 40), (542, 40, 44, 40, 44), (543, 44, 44, 44, 44)]
    answer = reviewed(tmp_path, [(DAY, "2317", "空", 542, 44, 543, 44)], {(DAY, "2317"): stock}, indexes={(DAY, "TAIEX"): index})["entries"]
    assert [cell and cell["count"] for cell in answer["sides"][1]["windows"]["day"]["cells"][1]] == [None, 1, None]


def test_a_loss_is_a_stop_left_undone_a_fast_market_or_neither(tmp_path):
    slow = bars(*([40, 39.7] + [39.7] * 20 + [39.5]))
    fast = bars(40, 40, 40, 39, 38.9)
    small = bars(40, 39.95, 39.9, 39.9)
    days = ["2026-10-13", "2026-10-14", "2026-10-15"]
    answer = reviewed(tmp_path, [(days[0], "2317", "多", 540, 40, 562, 39.5), (days[1], "2317", "多", 540, 40, 544, 38.9),
                                 (days[2], "2317", "多", 540, 40, 543, 39.9)], {(days[0], "2317"): slow, (days[1], "2317"): fast, (days[2], "2317"): small})
    assert count_of(answer["losses"]["discipline"]) == {"held": 1, "kept": 1, "inside": 1}


def test_a_loss_is_the_markets_or_the_stocks_own(tmp_path):
    fall, rise = bars(*(100 - step for step in range(12))), bars(*(100 + step for step in range(12)))
    days = ["2026-10-13", "2026-10-14", "2026-10-15"]
    stock = bars(*(40 - 0.1 * step for step in range(12)))
    answer = reviewed(tmp_path, [(day, "2317", "多", 540, 40, 550, 39) for day in days], {(day, "2317"): stock for day in days},
                      indexes={(days[0], "TAIEX"): fall, (days[0], "IX0028"): fall, (days[1], "TAIEX"): fall, (days[1], "IX0028"): rise, (days[2], "TAIEX"): rise, (days[2], "IX0028"): rise},
                      industries={"2317": Industry("電子", "IX0028")})
    assert count_of(answer["losses"]["market"]) == {"all": 1, "part": 1, "stock": 1}
    [stock] = answer["losses"]["stocks"]
    assert (stock["code"], stock["count"], stock["all_count"]) == ("2317", 3, 3)
    assert [group["stocks"][0]["count"] for group in answer["losses"]["market"]] == [1, 1, 1]
    first = next(why for why in answer["losses"]["trades"] if why["market"] == "all")
    assert (first["market"], first["discipline"], first["stop_minute"], first["held_past"]) == ("all", "held", 543, 7)
    assert first["market_moved"] < 0 and first["industry"] == "電子"


def test_reversals_and_both_sides_squeezed(tmp_path):
    days = ["2026-10-13", "2026-10-14", "2026-10-15"]
    answer = reviewed(tmp_path, [
        (days[0], "2317", "多", 540, 40, 550, 39), (days[0], "2317", "空", 551, 39, 560, 37),     # turned and won
        (days[1], "2317", "多", 540, 40, 550, 39), (days[1], "2317", "空", 551, 39, 560, 40),     # both squeezed
        (days[2], "2317", "空", 540, 40, 550, 41), (days[2], "2317", "多", 551, 41, 560, 40),     # both, the short first
        (days[2], "2330", "多", 561, 40, 570, 42),                                                # another stock: no reversal
    ], {})
    assert {item["key"]: item["count"] for item in answer["behaviours"]["reversals"]} == {"turn_win": 1, "squeezed_long": 1, "squeezed_short": 1}


def test_adding_to_a_position_is_one_round(tmp_path):
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 560, 41), (DAY, "2317", "多", 550, 40.5, 560, 41)], {})
    assert (answer["activity"]["avg_count"], answer["activity"]["avg_lots"]) == (1, 2)


def test_a_squeezed_pair_left_added_to_or_turned(tmp_path):
    # Longs at 40.00 squeezed five ticks in 09:03: as much again costs 39.75, the best ask of then. 2317 goes on down to 38, 2603 comes back to 42: adding wins where turning loses.
    down, back = bars(40, 39.9, 39.8, 39.7, 39, 38, 38), bars(40, 39.9, 39.8, 39.7, 41, 42, 42)
    trades = [(DAY, "2317", "多", 540, 40, 545, 38), (DAY, "2603", "多", 540, 40, 545, 42)]
    answer = reviewed(tmp_path, trades, {(DAY, "2317"): down, (DAY, "2603"): back}, indexes={(DAY, "TAIEX"): bars(100, 99, 99, 99, 99)})["squeeze"]
    assert (answer["count"], answer["late"], answer["wins"]) == (2, 0, 1) and answer["added"] == 39750
    close = answer["until"][-1]
    ways = {way["key"]: way for way in close["ways"]}
    falling, rising = sorted((item["made"][-1] for item in answer["trades"]), key=lambda made: made["hold"])
    assert falling["add"] < falling["hold"] < falling["stop"] < 0 < falling["turn"] and rising["turn"] < rising["stop"] < 0 < rising["hold"] < rising["add"]
    assert ways["add"]["deepest"] == ways["add"]["worst"] == falling["add"] and ways["stop"]["extra"] == 0
    assert ways["add"]["extra"] == pytest.approx(ways["add"]["profit"] - ways["stop"]["profit"], abs=1) and "best" not in close, "figures only"
    seen = {condition["key"]: {value["key"]: value["count"] for value in condition["values"]} for condition in close["conditions"]}
    assert (seen["market_day"]["against"], seen["ahead"]["start"], seen["side"]["long"], seen["speed"]["fast"]) == (2, 2, 2, 2)


def test_a_kind_of_day_is_kept_out_of_and_each_side_is_held_on_for_itself(tmp_path):
    up = bars(40, 41, 42, 43, 44, 45, 45)
    trades = [(DAY, "2317", "多", 540, 40, 541, 41), (DAY, "2603", "空", 542, 40, 543, 39)]
    simulator, markets = machine(tmp_path, trades, {(DAY, "2317"): up, (DAY, "2603"): bars(41, 41, 40, 39, 38, 37, 37)})
    asked = lambda **values: simulator.answer(Plan.read({key: str(value) for key, value in values.items()}))["result"]
    longs, shorts = asked(on="longer_long", longer_long=3), asked(on="longer_short", longer_short=3)
    assert longs["net"] > 0 < shorts["net"] and asked(on="longer_long,longer_short", longer_long=3, longer_short=3)["net"] == pytest.approx(longs["net"] + shorts["net"], abs=1)
    assert asked(on="avoid", avoid="side.long")["count"] == 1 and asked(on="avoid", avoid="side.long+time.late")["count"] == 2, "every part of it must hold"
    assert asked(on="avoid", avoid="side.long,side.short")["count"] == 0
    for wrong in ("order.2", "held.long", "side.up", "side"):
        with pytest.raises(ValueError):
            Plan.read({"avoid": wrong})
    assert [trade.code for trade in markets.like({"side": "short"}, Scope())] == ["2603"] and markets.like({"side": "short"}, Scope(side="long")) == []


def test_conditions_act_together_and_the_first_one_met_decides(tmp_path):
    # Bought at 40, sold at 41 in 09:02. It went on to 42 in 09:04, was back at 41.50 in 09:06 and closed at 43 in 09:10.
    path = bars(40, 40.5, 41, 41.5, 42, 41.8, 41.5, 42, 42.5, 43, 43)
    simulator, _markets = machine(tmp_path, [(DAY, "2317", "多", 540, 40, 542, 41)], {(DAY, "2317"): path})
    asked = lambda **values: simulator.answer(Plan.read({key: str(value) for key, value in values.items()}))
    alone, longer, both = asked(on="trail", trail=5), asked(on="longer_long", longer_long=5), asked(on="trail,longer_long", trail=5, longer_long=5)
    assert alone["result"]["net"] == 0 and alone["trades"] == [], "it had not fallen back before it was sold"
    assert longer["result"]["net"] > both["result"]["net"] > 0
    [trade] = both["trades"]
    assert trade["by"] == ["trail", "longer_long"] and [(item["key"], item["at"]) for item in trade["met"]] == [("trail", 546), ("longer_long", 547)], "held on, it fell back five ticks first"
    assert both["beside"] == {"trail": both["result"]["net"] - longer["result"]["net"], "longer_long": both["result"]["net"]}
    held = both["held"]["longer_long"]
    assert (held["count"], held["average"], held["middle"], held["after"]) == (1, 2, 2, 7) and both["held"]["longer_short"]["average"] is None
    grid = both["grid"]
    assert (grid["row"], grid["column"], grid["pairs"]) == ("trail", "longer_long", [["trail", "longer_long"]])
    assert grid["cells"][grid["rows"].index(5)][grid["columns"].index(5)]["net"] == both["result"]["net"] and alone["grid"] is None
    three = simulator.answer(Plan.read({"on": "stop,trail,longer_long"}), Scope(), ("longer_long", "stop"))["grid"]
    assert (three["row"], three["column"], len(three["pairs"])) == ("longer_long", "stop", 3)
    assert next(item for item in both["values"]["trail"] if item["value"] == 5)["net"] == both["result"]["net"], "a value is tried with the others staying"


def test_a_rule_is_kept_to_or_broken_by_the_trades_after_it(tmp_path):
    before, slow, quick = "2026-10-13", "2026-10-14", DAY
    down = bars(40, 39.7, *[39.5] * 10, 39)
    trades = [(before, "2317", "多", 540, 40, 551, 39), (slow, "2317", "多", 540, 40, 551, 39), (quick, "2317", "多", 540, 40, 543, 39.5), (quick, "2603", "多", 545, 40, 546, 41)]
    simulator, _markets = machine(tmp_path, trades, {(day, "2317"): down for day in (before, slow, quick)})
    now = [datetime(2026, 10, 13, 14)]
    book = RuleBook(tmp_path / "rules.json", clock=lambda: now[0])
    assert (answer := rules_answer(simulator, book.sets()))["current"] is None and answer["past"] == []
    book.keep({"on": "stop,rounds,turn", "stop": "5", "rounds": "1"})
    current = rules_answer(simulator, book.sets())["current"]
    assert (current["before"]["count"], current["after"]["count"], current["after"]["broken"], current["unseen"]) == (1, 3, 2, 1)
    assert {item["key"]: item["count"] for item in current["by"]} == {"rounds": 1, "stop": 1} and current["unchecked"] == ["turn"], "out two minutes after the stop kept to it"
    assert next(item for item in current["by"] if item["key"] == "stop")["change"] > 0 > next(item for item in current["by"] if item["key"] == "rounds")["change"]
    earlier = rules_answer(simulator, book.sets(), "2026-10-01")["current"]
    assert (earlier["before"]["count"], earlier["after"]["count"], earlier["early"]) == (0, 4, 1)
    now[0] = datetime(2026, 10, 14, 15)
    book.keep({"on": "losses"})
    answer = rules_answer(simulator, book.sets())
    assert (answer["current"]["after"]["count"], [item["after"]["count"] for item in answer["past"]]) == (2, [1])
    book.keep({"on": "rounds"})
    assert [item["plan"]["on"] for item in book.sets()] == ["stop,rounds,turn", "rounds"], "one ended as it was written was a slip"
    book.keep(None)
    assert rules_answer(simulator, book.sets())["current"] is None
    for wrong in ({"on": "none"}, {"on": "sleep"}):
        with pytest.raises(ValueError):
            book.keep(wrong)


def test_what_was_left_after_an_exit(tmp_path):
    left = bars(40, 40.5, 41, 43, 44, 44)
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 542, 41)], {(DAY, "2317"): left})
    kept, more = answer["behaviours"]["exits"]
    assert (kept["count"], more["count"], more["missed"]) == (0, 1, 3000)


def test_the_months_settlement_and_the_days_around_it():
    assert settlement_day(2026, 12) == date(2026, 12, 16)
    assert [settlement_label(date(2026, 12, day)) for day in (11, 14, 15, 16, 17, 18, 21)] == ["其他日子", "結算前 2 天", "結算前 2 天", "結算日", "結算後 2 天", "結算後 2 天", "其他日子"]


def test_the_model_is_read_before_the_entry_against_what_it_usually_said():
    usual = [("2317", minute, {"5m_up": 0.02, "5m_down": 0.30}) for minute in (600, 610, 620, 630)]
    by_code, by_stock = model_day([("2317", 550, {"5m_up": 0.04, "5m_down": 0.30}), *usual, ("2330", 550, {"5m_up": 0.9, "5m_down": 0.1})])
    typical = by_stock["2317"]
    view = model_view(by_code["2317"], typical, 553)
    assert (view["minute"], view["lean"]) == (550, "up"), "0.04 is above its usual 0.02, though below the down slot's number"
    assert model_view(by_code["2317"], typical, 550) is None, "the entry's own minute is not before it"
    assert model_view(by_code["2330"], by_stock["2330"], 553) is None, "one record says nothing of what is usual"


def test_a_group_of_few_days_makes_no_claim(tmp_path):
    answer = reviewed(tmp_path, [(DAY, "2317", "多", 540, 40, 550, 42)], {})
    [stock] = answer["divisions"]["stock"]
    assert stock["total_count"] == 1


def test_an_unknown_stop_is_refused(tmp_path):
    with pytest.raises(ValueError):
        reviewed(tmp_path, [], {}, stop=31)


# ---- the store and the service


class Broker:
    def __init__(self, state="DONE"):
        self.asked, self.state = [], state

    def __call__(self, market, code, dates):
        self.asked.append((market, code, tuple(dates)))
        days = [{"date": day, "minutes": [[540, 40, 40, 40, 40, 1], [550, 39, 39, 39, 39, 1]]} for day in dates]
        return {"state": self.state, "days": days if self.state == "DONE" else days[:1]}


def wait_for(store):
    import time
    for _ in range(200):
        if store.status()["state"] != "RUNNING":
            return store.status()
        time.sleep(0.01)
    raise AssertionError(store.status())


def store_of(tmp_path, broker, local=lambda *_key: [], now=datetime(2026, 10, 16, 10)):
    return TradeDayBars(tmp_path / "bars.db", fetch=broker, local=local, clock=lambda: now.replace(tzinfo=timezone(timedelta(hours=8))))


def test_a_day_is_taken_from_this_machine_before_the_broker_and_kept(tmp_path):
    broker = Broker()
    local = lambda market, code, day: [[540, 1, 1, 1, 1, 1]] if code == "2330" else []
    store = store_of(tmp_path, broker, local)
    keys = [("STK", "2330", DAY), ("STK", "2317", DAY)]
    store.start(keys)
    assert wait_for(store) == {"state": "DONE", "done": 2, "total": 2, "error": ""}
    assert broker.asked == [("STK", "2317", (DAY,))]
    assert store.read(keys)[("STK", "2330", DAY)] == [(540, 1.0, 1.0, 1.0, 1.0)]
    assert store_of(tmp_path, broker, local).missing(keys) == []


def test_a_day_still_trading_is_not_missing_yet(tmp_path):
    store = store_of(tmp_path, Broker(), now=datetime(2026, 10, 15, 11))
    assert store.missing([("STK", "2317", DAY)]) == []


def test_a_used_up_quota_keeps_what_came_and_says_so(tmp_path):
    store = store_of(tmp_path, Broker("QUOTA_FULL"))
    store.start([("STK", "2317", "2026-10-14"), ("STK", "2317", DAY)])
    run = wait_for(store)
    assert (run["state"], run["done"]) == ("QUOTA_FULL", 1) and run["error"]


def test_the_service_answers_again_once_the_days_are_in(tmp_path):
    ledger = ledger_of(tmp_path, (DAY, "2317", "多", 540, 40, 550, 39))
    store = store_of(tmp_path, Broker())
    review_ = DaytradeReview(ledger, store, industry=lambda _code: Industry("電子", "IX0028"), model_records=lambda _day, _codes: [], model_signature=lambda _day: None, rules=RuleBook(tmp_path / "rules.json"))
    before = review_.get("台股")
    assert before["coverage"] == {"pairs": 1, "covered": 0, "by_print": 0, "missing_days": 6}, "the stock, 大盤 and its industry, and the day before for its close"
    [bare] = review_.day("台股", DAY, "2317")["trades"]
    assert bare["course"] is None and bare["origin"] is None, "nothing is told of minutes that are not held"
    review_.fill()
    wait_for(store)
    after = review_.get("台股")
    assert after["coverage"] == {"pairs": 1, "covered": 1, "by_print": 0, "missing_days": 0}
    net = lambda slip: review_.plan("台股", {"on": "stop", "slip": slip})["result"]["net"]
    assert net("0") > net("1") > net("3") and review_.get("台股", {"slip": "1"})["total"] == after["total"]
    for wrong in (review_.get, review_.plan, review_.rules):
        with pytest.raises(ValueError):
            wrong("台股", {"slip": "4"})
    day = review_.day("台股", DAY, "2317")
    assert {name: day[name] for name in ("stock", "market", "industry")} == {name: [[540, 40.0], [550, 39.0]] for name in ("stock", "market", "industry")}
    [told], [course] = day["trades"], review_.every("台股", {})["trades"]
    assert told["id"] == after["pairs"][0]["id"] and told["course"] == {key: value for key, value in course.items() if key != "id"}, "opened from any list, a pair is told as in 每一筆"
    assert told["moved"].keys() == {"market", "industry", "stock"} and told["industry"] == "電子"
    assert told["origin"]["prints"] is None and told["origin"]["source"] == "shioaji" and told["origin"]["stored_at"]
    with pytest.raises(ValueError):
        review_.day("台股", DAY, "2330")
    with pytest.raises(ValueError):
        review_.get("美股")
    assert review_.get("台股", {"scope": "short"})["pairs"] == [] and len(review_.get("台股", {"scope": "short"})["others"]) == 1
    key = "|".join(review_.get("台股")["pairs"][0][part] for part in ("buy_trade_id", "sell_trade_id"))
    left = review_.get("台股", {"without": key})
    assert (left["coverage"]["pairs"], left["total"], len(left["without"])) == (0, {"profit": 0, "wins": 0, "days": 0}, 1)
    assert review_.markets("台股", {"side": "long"})["entries"]["sides"][0]["count"] == 1
    review_.keep_rules({"on": "stop"})
    assert review_.rules("台股", {})["current"]["on"] == ["stop"]
    with pytest.raises(ValueError):
        review_.get("台股", {"mood": "1"})


def test_what_was_worked_out_of_a_day_is_kept_until_what_it_is_made_of_changes(tmp_path, monkeypatch):
    from service.account import daytrade_kept

    ledger, moment = ledger_of(tmp_path, (DAY, "2317", "多", 540, 40, 550, 41), (DAY, "2317", "多", 540, 40, 550, 41), (DAY, "2317", "空", 545, 40.2, 550, 41)), [datetime(2026, 10, 16, 10)]
    store = TradeDayBars(tmp_path / "days.db", fetch=lambda *_asked: {"state": "DONE", "days": []}, local=lambda *_key: [], clock=lambda: moment[0].replace(tzinfo=timezone.utc))
    rows = [[32400 + second, 40 + 0.05 * (second % 7) + second / 600, 1, 1 if second % 3 else -1] for second in range(0, 1200, 4)]
    store.save("STK", "2317", DAY, bars(*(40 + step / 10 for step in range(20))), "test")
    store.save_ticks("2317", DAY, rows, "test")
    asked, made = [], []
    said = lambda _day, _codes: asked.append(1) or [("2317", 530, {"5m_up": 0.4})]
    monkeypatch.setattr(daytrade_kept, "read_held", lambda core, trade: made.append(trade.id) or read_held(core, trade))

    def answers(signature=(1, 2)):
        """What a service just started says, and how much of it was worked out anew."""
        asked.clear(), made.clear()
        review_ = DaytradeReview(ledger, store, industry=lambda _code: Industry("電子", "IX0028"), model_records=said, model_signature=lambda _day: signature, rules=RuleBook(tmp_path / "rules.json"))
        found = [review_.get("台股"), review_.get("台股", {"slip": "2", "stop": "3"}), review_.markets("台股", {}), review_.plan("台股", {"on": "stop,turn,trail,longer_long"})]
        return found, len(made), len(asked)

    first, worked, read = answers()
    assert (worked, read, first[0]["coverage"]["by_print"]) == (3, 1, 2)
    assert answers() == (first, 0, 0), "the same answers, nothing worked out again: two pairs alike are still two"
    assert answers(signature=(2, 2))[1:] == (0, 1), "the model's record was written to"
    moment[0] = datetime(2026, 10, 16, 11)
    store.save_ticks("2317", DAY, rows[:200], "test")
    again, worked, _read = answers()
    assert worked == 3 and again != first, "the day's prints are others"
    ledger.accounting_core.tw_fee_rate *= 2
    assert answers()[1] == 3, "charged otherwise"
    monkeypatch.setattr(daytrade_kept, "_source", lambda module: module.__name__.encode())
    assert answers()[1] == 3, "worked out by other code"


def test_a_day_whose_record_is_damaged_is_left_out_and_the_others_still_come(tmp_path):
    from service.market.history.rust_historical_store_reader import PartitionDamaged

    def prints(code, _day):
        if code == "2317":
            raise PartitionDamaged("cut short")
        return [[32400, 40, 1, 1]]

    store = TradeDayBars(tmp_path / "days.db", fetch=lambda *_asked: {"state": "DONE", "days": []}, local=lambda *_key: [], prints=prints)
    store._bring_ticks([("2317", DAY), ("2330", DAY)])
    assert store.stamps().keys() == {("2330", DAY)}


def test_a_days_prints_are_kept_as_they_were(tmp_path):
    from service.account.daytrade_kept import _pack_day, _unpack_day

    day = DayTicks.of([[32400.123 + second * 1.7, 99.5 + 0.1 * (second % 9), 1, 1, 99.4, 99.5 + 0.1 * (second % 9)] for second in range(500)] + [[46800.5, 101, 1, 0, 0.0, 0.0]], "stock")
    assert _unpack_day(_pack_day(day), "stock") == day


def test_an_industry_is_named_by_its_index_and_is_one_group_on_both_boards():
    from service.market.reference.sector_indexes import industry_label

    assert industry_label("24", "tse") == industry_label("24", "otc") == "半導體"
    assert industry_label("00", "tse") == ""
