"""The days a question of 帳務中心 names: a period counted from its market's today, or dates of its own.

Today is the market's date everywhere (capital.market_today: 美股 is New York's), and a period starts where
`period_start` says, so the figures of a period and the trades listed for it are always of the same days.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Any

from service.account import capital

PERIODS = ("week", "month", "m3", "all")


def checked_date(value: Any) -> str:
    """A date asked for, as YYYY-MM-DD (iso_trading_date, the one rule for a date given as text)."""
    # Imported when first needed: its module reads the time-zone database, which importing the ledger must not.
    from service.market.shared.session_identity_contract import iso_trading_date

    try:
        return iso_trading_date(value)
    except ValueError as exc:
        raise ValueError(f"date must be YYYY-MM-DD, not {value!r}") from exc


def period_start(period: str, today: str) -> str:
    """The first date of 本週 (from Monday), 本月 or 近三月 (from the same day three months back) up to `today`; "" for all."""
    day = date.fromisoformat(today)
    if period == "week":
        return (day - timedelta(days=day.weekday())).isoformat()
    if period == "month":
        return day.replace(day=1).isoformat()
    if period == "m3":
        month = day.month - 3
        year, month = (day.year, month) if month > 0 else (day.year - 1, month + 12)
        for number in range(day.day, 0, -1):
            try:
                return date(year, month, number).isoformat()
            except ValueError:  # not an error: that month is shorter; its last day is used
                continue
    return ""


def asked_days(market: str, period: Any = "all", start: Any = "", end: Any = "") -> tuple[str, str]:
    """The first and the last date asked for ("" for no end of its own): a named period's up to the market's today, or
    `start` and `end` as given."""
    name = str(period or "all")
    if name not in PERIODS:
        raise ValueError(f"period must be one of {', '.join(PERIODS)}, not {name!r}")
    if name == "all":
        return checked_date(start) if start else "", checked_date(end) if end else ""
    if start or end:
        raise ValueError(f"{name!r} has its own dates")
    today = capital.market_today(market)
    return period_start(name, today), today
