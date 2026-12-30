"""當沖 pairs minute by minute (service/account/daytrade_course.py), added up (daytrade_progress.py), the largest losses
(daytrade_big.py), the two ways of leaving that look at the money and at a profit not yet reached, and the days under 我的規則."""
from __future__ import annotations

import pytest

from service.account.accounting_core import AccountingCore
from service.account.daytrade_big import big_losses
from service.account.daytrade_boards import board_of
from service.account.daytrade_course import Run, course_of, counts, stood_ahead, stretches
from service.account.daytrade_holding import read_held
from service.account.daytrade_plan import Plan, Simulator
from service.account.daytrade_progress import after, every, progress, read_splits
from service.account.daytrade_rules import rules_answer
from service.account.daytrade_stops import Trade, net_at, rounds_by_day
from tests.support.daytrade_days import DAY, bars, ledger_of, tried_of

CORE = AccountingCore()
ENTRY = 545


def trades_of(tmp_path, *asked):
    """`asked`: (side, exit minute, exit price, the closes from the minute after the entry on); bought at 60, where a Tick is
    0.1 and fees and tax take three of them."""
    orders, paths = [], {}
    for number, (side, exit_, exit_price, closes) in enumerate(asked):
        code = f"{2000 + number}"
        orders.append((DAY, code, side, ENTRY, 60.0, exit_, exit_price))
        paths[code] = bars(*[60.0] * (ENTRY - 540 + 1), *closes)
    pairs = ledger_of(tmp_path, *orders).get_realized(None, trade_type="當沖")
    return sorted((Trade(pair, paths[pair["code"]]) for pair in pairs), key=lambda trade: trade.code)


def courses(trades):
    return [(trade, course_of(CORE, trade)) for trade in trades]


@pytest.mark.parametrize("exit_price, closes, first, kind", [
    (61.0, [60.6, 60.8, 61.0, 61.0, 61.0], "up", "right"),
    (59.0, [60.6, 60.8, 59.5, 59.0, 59.0], "up", "right_wrong"),
    (61.0, [60.6, 60.8, 59.0, 59.0, 61.0, 61.0, 61.0], "up", "right_wrong_right"),
    (59.0, [59.5, 59.0, 59.0, 59.0], "straight", "wrong"),
    (59.0, [60.1, 59.5, 59.0, 59.0], "bit", "wrong"),
    (61.0, [59.5, 59.0, 61.0, 61.0, 61.0], "straight", "wrong_right"),
    (59.0, [59.5, 59.0, 61.0, 61.0, 61.0, 59.0, 59.0], "straight", "wrong_right_wrong"),
])
def test_a_pair_is_told_by_how_it_set_off_and_came_out(tmp_path, exit_price, closes, first, kind):
    (trade,) = trades_of(tmp_path, ("多", ENTRY + len(closes), exit_price, closes))
    course = course_of(CORE, trade)
    assert (course.first, course.kind) == (first, kind)
    assert course.right == (first == "up") and (course.back is None) == (kind not in ("right_wrong_right", "wrong_right", "wrong_right_wrong"))


@pytest.mark.parametrize("exit_price, closes, ups", [
    (59.0, [59.5, 59.0, 59.0, 59.0], 0),
    (61.0, [60.6, 60.8, 61.0, 61.0, 61.0], 1),
    (61.0, [61.0, 61.0, 59.0, 59.0, 61.0, 61.0, 59.0, 59.0, 61.0, 61.0, 61.0], 3),
])
def test_a_pair_is_told_by_how_many_times_it_came_to_a_profit(tmp_path, exit_price, closes, ups):
    (pair,) = courses(trades_of(tmp_path, ("多", ENTRY + len(closes), exit_price, closes)))
    said = {split["key"]: split for split in every([pair], {})["splits"]}["ups"]
    assert pair[1].ups == ups and [value["key"] for value in said["values"] if value["count"]] == [str(ups)]
    assert every([pair], {"ups": str(ups)})["trades"] and not every([pair], {"ups": "4"})["trades"]


def test_a_short_is_judged_the_other_way_round(tmp_path):
    down, up = [59.4, 59.0, 59.0, 59.0], [60.6, 61.0, 61.0, 61.0]
    trades = trades_of(tmp_path, ("空", ENTRY + 4, 59.0, down), ("空", ENTRY + 4, 61.0, up))
    assert [(course.first, course.kind) for _trade, course in courses(trades)] == [("up", "right"), ("straight", "wrong")]


def test_each_minute_is_what_leaving_then_would_have_made(tmp_path):
    (trade,) = trades_of(tmp_path, ("多", ENTRY + 4, 59.0, [60.6, 60.8, 59.5, 59.0]))
    course, net = course_of(CORE, trade), lambda price: round(net_at(CORE, trade, price))
    assert course.at[0] == net(60.0) < 0, "leaving at the entry price costs the fees and the tax"
    assert course.at[-1] == course.net(99, trade.profit) == round(trade.profit)
    assert max(course.peaks) == course.best and all(peak >= 0 for peak in course.peaks)
    assert course.line == net(59.9), "one Tick worse than the entry is the spread it paid, not a loss of its own"
    assert course.worst == min(course.at)
    assert [course.by_clock(minute, trade.profit) for minute in (ENTRY - 1, ENTRY, ENTRY + 2, 800)] == [0, course.at[0], course.at[2], round(trade.profit)]
    assert course.settled == 3, "ahead for the last time at the second minute, losing from the third on"


def test_a_side_counts_once_it_stood_a_minute():
    ahead = lambda points, end: stretches(points, end, -100, "w")
    assert ahead([(0, 5), (0.4, -5), (0.6, 5)], 3) == [Run(0, 3, pytest.approx(2.8))], "a dip shorter than a minute is part of it"
    assert not counts(ahead([(0, -5), (1, 5), (1.5, -5)], 3)[0]), "half a minute ahead is no direction"
    assert stood_ahead([(0, -5), (1, 5), (1.5, -5), (4, 5)], 9) == 5, "known a minute after it began"
    assert stood_ahead([(0, -5), (1, 5), (1.5, -5)], 9) is None


def test_the_ways_that_look_at_the_money_and_at_a_profit_not_yet_reached(tmp_path):
    lost, late, soon = trades_of(tmp_path, ("多", ENTRY + 20, 58.0, [59.8] * 6 + [59.0] * 5 + [58.0] * 9), ("多", ENTRY + 20, 61.0, [59.9] * 12 + [61.0] * 8), ("多", ENTRY + 20, 59.0, [61.0] * 3 + [59.0] * 17))
    left = {name: read_held(CORE, trade).left for name, trade in (("lost", lost), ("late", late), ("soon", soon))}
    hit = left["lost"]["percent"][200]
    assert hit.made <= -0.02 * 60_000 < left["lost"]["percent"][100].made + 600 and 500 not in left["lost"]["percent"], "it never lost 5 percent"
    assert not left["late"]["percent"].get(100)
    assert 10 in left["lost"]["notyet"] and 10 in left["late"]["notyet"] and 10 not in left["soon"]["notyet"], "one that had been ahead is not left by it"
    assert 15 not in left["late"]["notyet"] and left["late"]["notyet"][10].made < 0


def test_the_pairs_added_up_name_the_trades_they_are_counted_from(tmp_path):
    trades = trades_of(tmp_path, ("多", ENTRY + 4, 61.0, [60.6, 61.0, 61.0, 61.0]), ("多", ENTRY + 4, 59.0, [59.5, 59.0, 59.0, 59.0]), ("空", ENTRY + 4, 59.0, [59.4, 59.0, 59.0, 59.0]), ("多", ENTRY + 6, 61.0, [59.0, 59.0, 59.0, 61.0, 61.0, 61.0]))
    pairs = courses(trades)
    ids = [trade.id for trade in trades]
    whole = every(pairs, {})
    assert [item["id"] for item in whole["trades"]] == ids and {share["key"]: share["count"] for share in whole["shares"]}["wrong_first"] == 2
    chosen = every(pairs, {"first": "straight"})
    assert [item["id"] for item in chosen["trades"]] == [ids[1], ids[3]]
    assert {value["key"]: value["count"] for value in chosen["splits"][0]["values"]} == {"up": 2, "brief": 0, "bit": 0, "straight": 2}, "a choice does not empty its own row"
    assert {value["key"]: value["count"] for value in next(split for split in chosen["splits"] if split["key"] == "kind")["values"]}["wrong_right"] == 1
    sides = {split["key"]: {value["key"]: value["count"] for value in split["values"] if value["count"]} for split in whole["splits"]}
    assert sides["won_at"] == {"up_m1": 2, "wrong_m1": 1} and sides["lost_at"] == {"wrong_m1": 1}, "one that won may first have gone wrong"
    assert [item["id"] for item in every(pairs, {"won_at": "wrong_m1"})["trades"]] == [ids[3]]
    with pytest.raises(ValueError):
        read_splits({"first": "sideways"})

    said = progress(pairs, 2)
    assert said["count"] == 4 and [group["count"] for group in said["setting_off"]["firsts"]] == [2, 0, 0, 2]
    assert sum(said["flow"][key][2] for key in ("won_out", "ahead", "between", "losing", "lost_out")) == 4
    assert said["flow"]["profit"][-1] == round(sum(trade.profit for trade in trades))
    assert said["clock"]["profit"][0] == 0 and said["clock"]["profit"][-1] == said["flow"]["profit"][-1] and max(said["clock"]["held"]) == 4
    assert [(group["count"], group["by"][-1]) for group in said["settled"]] == [(3, 3), (1, 1)]
    assert said["ahead"]["chosen"]["late"]["pair_ids"] == [ids[1], ids[3]] and said["ahead"]["late"]["wins"][1] == 1
    assert said["under"]["chosen"]["again"]["pair_ids"] == [ids[3]]
    assert progress([], 2)["usual"] == [] and progress([], 2)["ahead"]["middle"] is None


def test_what_holding_on_adds_is_counted_from_the_exit_or_from_a_stop(tmp_path):
    trades = trades_of(tmp_path, ("多", ENTRY + 4, 59.0, [59.5, 59.0, 59.0, 59.0, 60.0, 61.0, 61.0, 61.0]))
    pairs, tried = courses(trades), tried_of(CORE, trades)
    (group,) = after(CORE, pairs, tried, at=3)["groups"]
    assert group["key"] == "lost" and group["middle"][0] == 0 and group["middle"][3] == round(net_at(CORE, trades[0], 61.0) - trades[0].profit)
    assert group["better"] == {"count": 1, "pair_ids": [trades[0].id]}
    (stopped,) = after(CORE, pairs, tried, "stop", 5, 1)["groups"]
    assert stopped["middle"][1] <= 0 < stopped["middle"][-1]
    with pytest.raises(ValueError):
        after(CORE, pairs, tried, "hope", 5)


def test_a_large_loss_is_one_holding_with_what_was_added_to_it(tmp_path):
    path = bars(*[60.0] * 6, *[59.0] * 10, *[58.0] * 20)
    ledger = ledger_of(tmp_path, (DAY, "2330", "多", ENTRY, 60.0, 570, 58.0), (DAY, "2330", "多", 550, 59.0, 570, 58.0), (DAY, "2303", "空", ENTRY, 60.0, 560, 58.0))
    trades = [Trade(pair, path) for pair in ledger.get_realized(None, trade_type="當沖")]
    boards = {trade.id: board_of(trade, {"market": ([], None), "industry": ([], None), "stock": (path, 60.0)}) for trade in trades}
    said = big_losses(trades, rounds_by_day(trades), boards, {trade.id: course_of(CORE, trade) for trade in trades}, {}, tried_of(CORE, trades), 5, 5)
    (holding,) = said["rounds"]
    assert (said["holdings"], said["losing"]) == (2, 1) and holding["profit"] == said["big"] == said["lost"]
    assert [(more["minute"], more["lots"], more["losing"]) for more in holding["added"]] == [(550, 1.0, True)] and holding["stop"]["change"] > 0
    traits = {trait["key"]: {value["key"]: (value["big"]["count"], value["every"]["count"]) for value in trait["values"]} for trait in said["traits"]}
    assert traits["added"] == {"none": (0, 1), "losing": (1, 1), "ahead": (0, 0)} and traits["side"] == {"long": (1, 1), "short": (0, 1)}
    assert all(value["every"]["of"] == 0 for value in next(trait for trait in said["traits"] if trait["key"] == "market")["values"]), "nothing is said of what is not known"
    with pytest.raises(ValueError):
        big_losses(trades, {}, boards, {}, {}, tried_of(CORE, trades), 7)


def test_the_days_under_a_rule_say_which_trades_broke_it_and_what_that_cost(tmp_path):
    trades = trades_of(tmp_path, ("多", ENTRY + 20, 58.0, [59.5] * 5 + [59.0] * 5 + [58.0] * 10), ("多", ENTRY + 4, 61.0, [60.6, 61.0, 61.0, 61.0]))
    simulator = Simulator(CORE, trades, rounds_by_day(trades), {}, tried_of(CORE, trades), {})
    (said,) = rules_answer(simulator, [{"since": f"{DAY}T00:00", "until": "", "plan": Plan(on=frozenset({"percent"}), percent=100).named()}])["current"]["days"]
    assert (said["date"], said["count"], said["broken"]) == (DAY, 2, 1) and said["profit"] == round(sum(trade.profit for trade in trades))
    assert said["change"] > 0 and set(said["pair_ids"]) == {trade.id for trade in trades}
