"""A trade's time is kept as precise as it was entered, and what was entered to the second is read to the second."""
import pytest

from service.account.account_ledger_service import AccountLedgerService
from service.account.daytrade_stops import Trade, rounds_by_day
from service.account.daytrade_ticks import DayTicks
from service.account.trade_metrics import clock_second, held_minutes
from tests.support.daytrade_days import DAY, bars, ledger_of

AT = lambda minute, second: minute + second / 60


def prints(*rows):
    return DayTicks.of([[9 * 3600 + second, price, 1, side] for second, price, side in rows], "stock")


def test_a_time_is_kept_as_it_was_entered():
    kept = AccountLedgerService.normalize_time
    assert [kept(text) for text in ("9:31", "09:31:07", "2026/12/29 09:31:07", "09：31", "")] == ["09:31", "09:31:07", "09:31:07", "09:31", ""]
    assert (clock_second("09:31"), clock_second("09:31:00"), clock_second("09:31:07")) == (None, 0, 7), "the minute alone is not its second 0"


def test_the_time_held_has_seconds_only_when_both_ends_have_them():
    assert held_minutes("12:22:24", "12:44:07") == "21.7167"
    assert held_minutes("12:22:24", "12:44") == held_minutes("12:22", "12:44") == "22"
    assert held_minutes("12:22:07", "12:44:07") == "22" and held_minutes("", "12:44") == "0"


def test_a_pair_carries_its_seconds_and_a_second_later_trade_comes_later(tmp_path):
    ledger = ledger_of(tmp_path, (DAY, "2317", "空", AT(742, 24), 51.6, AT(764, 7), 51.8))
    [pair] = ledger.get_realized(None, trade_type="當沖")
    assert (pair["entry"]["time"], pair["exit"]["time"], pair["entry_minute"], pair["hold_period"]) == ("12:22:24", "12:44:07", 742, 21.7167)
    # Both in one minute: sold first is a 空, bought first a 多.
    same = ledger_of(tmp_path / "same", (DAY, "2317", "空", AT(742, 24), 51.6, AT(742, 50), 51.5)).get_realized(None, trade_type="當沖")
    assert [row["direction"] for row in same] == ["空"]


def test_a_fill_is_the_print_of_its_second(tmp_path):
    # 40.00 trades at 09:00:05, :30 and :50; 39.60 at 09:03:10 and :40.
    day = prints((5, 40, 1), (20, 40.05, 1), (30, 40, -1), (45, 40.05, 1), (50, 40, 1), (190, 39.6, -1), (200, 39.65, 1), (220, 39.6, -1), (230, 39.5, -1))
    placed = lambda entry, exit_: Trade(ledger_of(tmp_path / f"{entry}{exit_}", (DAY, "2317", "多", entry, 40, exit_, 39.6)).get_realized(None, trade_type="當沖")[0], bars(40, 40, 40, 39.6), day)
    exact, minute = placed(AT(540, 30), AT(543, 10)), placed(540, 543)
    assert (exact.start, exact.over) == (pytest.approx(AT(540, 30)), pytest.approx(AT(543, 10)))
    assert (minute.start, minute.over) == (pytest.approx(AT(540, 5)), pytest.approx(AT(543, 40))), "with only the minute: its first and its last print at the price"
    assert placed(AT(540, 52), AT(543, 10)).start == pytest.approx(AT(540, 52)), "40.00 stood then: entered at the second, not when it was first printed"
    assert placed(AT(540, 29), AT(543, 10)).start == pytest.approx(AT(540, 30)), "the broker's clock a second early"


def test_a_next_trade_in_the_same_minute_is_its_own_decision(tmp_path):
    rows = ledger_of(tmp_path, (DAY, "2317", "多", AT(540, 5), 40, AT(543, 10), 39.6), (DAY, "2317", "多", AT(543, 40), 39.5, AT(546, 0.5), 39.6)).get_realized(None, trade_type="當沖")
    rounds = rounds_by_day([Trade(row, bars(40, 40, 40, 39.6, 39.6, 39.6, 39.6)) for row in rows])[DAY]
    assert [round(item.closed - item.opened, 2) for item in rounds] == [3.08, 2.33]
