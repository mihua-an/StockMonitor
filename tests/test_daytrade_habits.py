"""當沖's comparisons and trends (service/account/daytrade_habits.py): two sides of a habit, each with how many trades it is of."""
from __future__ import annotations

from datetime import date, timedelta

from tests.support.daytrade_days import reviewed

DAYS = [(date(2026, 3, 2) + timedelta(days=offset)).isoformat() for offset in range(200) if (date(2026, 3, 2) + timedelta(days=offset)).weekday() < 5]


def relation(answer, key):
    return next(item for item in answer["relations"] if item["key"] == key)


def values(answer, key):
    return [(figure["value"], figure["count"]) for figure in relation(answer, key)["figures"]]


def test_how_long_wins_and_losses_were_held(tmp_path):
    def trades(win, loss):
        return [(day, "2317", "多", 540, 40, 540 + (win if index % 2 else loss) + index % 5, 41 if index % 2 else 39) for index, day in enumerate(DAYS[:40])]
    longer, shorter = reviewed(tmp_path / "a", trades(10, 90), {}), reviewed(tmp_path / "b", trades(90, 10), {})
    assert values(longer, "hold") == [(12, 20), (92, 20)] and len(relation(longer, "hold")["pair_ids"]) == 20
    assert values(shorter, "hold") == [(92, 20), (12, 20)] and relation(shorter, "hold")["pair_ids"] == []


def test_a_few_large_losses_that_decide_the_result_are_named(tmp_path):
    trades = [(day, "2317", "多", 540, 40, 550, 39.8) for day in DAYS[:18]] + [(day, "2317", "多", 540, 40, 550, 25) for day in DAYS[18:20]]
    worst = relation(reviewed(tmp_path, trades, {}), "worst")
    share, rest = worst["figures"]
    assert len(worst["pair_ids"]) == share["count"] == 2 and share["value"] > 0.8 and rest["count"] == 18


def test_going_in_again_sooner_after_a_loss(tmp_path):
    trades = []
    for index, day in enumerate(DAYS[:30]):
        won = index % 2
        again = 551 + (60 if won else 2) + index % 3
        trades += [(day, "2317", "多", 540, 40, 550, 41 if won else 39), (day, "2330", "多", again, 40, again + 5, 41)]
    assert values(reviewed(tmp_path, trades, {}), "rush") == [(62, 15), (4, 15)]


def test_each_figure_over_time(tmp_path):
    late = 60
    trades = [(day, "2317", "多", 540, 40, 560 if index >= late else 640 + index % 7, 41 if index % 2 else (39.8 if index >= late else 36)) for index, day in enumerate(DAYS[:80])]
    answer = reviewed(tmp_path, trades, {})["progress"]
    spans = {metric["key"]: metric["values"] for metric in answer["metrics"]}
    assert [period["count"] for period in answer["periods"]] == [20, 20, 20, 20]
    assert all(spans[key][-1] < spans[key][0] for key in ("loss_hold", "loss_size", "big_loss"))
    assert spans["win_rate"] == [0.5] * 4 and spans["held"] == [None] * 4, "no path, no word on the stop"


def test_an_empty_ledger_has_no_habits(tmp_path):
    answer = reviewed(tmp_path, [], {})
    assert not any(item["pair_ids"] or any(figure["count"] for figure in item["figures"]) for item in answer["relations"]) and answer["progress"]["periods"] == []
