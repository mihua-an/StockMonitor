"""The practice rounds the user finished in 交易模擬: ``<data>/trade_simulator/rounds.json``, newest first.

A record of its own: nothing here is in the paper ledger or the actual one, and neither reads it. A round is a day and
what was made on each stock that day; `actual` is what the user really made on that stock that day, null when they did
not trade it. A round in which nothing was filled is not kept.
"""
from __future__ import annotations

import json
import math
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

from service.market.shared.session_identity_contract import iso_trading_date
from service.platform.atomic_files import read_text_shared, write_json_atomic

SCHEMA = "trade-simulator-rounds-v1"
MAX_STOCKS = 500
_CODE = re.compile(r"[A-Z0-9]{1,16}")


class InvalidRound(ValueError):
    """What was sent is not a finished round."""


def _number(value: Any, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise InvalidRound(f"{what} 必須是數字")
    return round(value)


def checked_round(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict) or not isinstance(raw.get("stocks"), list) or not 1 <= len(raw["stocks"]) <= MAX_STOCKS:
        raise InvalidRound("一輪要有日期與至少一檔股票")
    try:
        day = iso_trading_date(str(raw.get("day") or ""))
    except ValueError as exc:
        raise InvalidRound("日期不正確") from exc
    stocks = []
    for item in raw["stocks"]:
        code = str((item or {}).get("code") or "").upper() if isinstance(item, dict) else ""
        if not _CODE.fullmatch(code):
            raise InvalidRound("股號不正確")
        trips = _number(item.get("count"), "趟數")
        if trips < 1:
            raise InvalidRound("趟數至少是 1")
        stocks.append({"code": code, "name": str(item.get("name") or code)[:64], "count": trips, "mine": _number(item.get("mine"), "損益"),
                       "actual": None if item.get("actual") is None else _number(item["actual"], "當時損益")})
    return {"day": day, "stocks": stocks}


class PracticeRounds:
    """The file's one writer (app_api)."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def read(self) -> list[dict[str, Any]]:
        """Newest first. A file that is there but is not this record raises: it is never taken for an empty one."""
        try:
            value = json.loads(read_text_shared(self.path))
        except FileNotFoundError:  # not an error: no round finished yet
            return []
        if not isinstance(value, dict) or value.get("schema") != SCHEMA or not isinstance(value.get("rounds"), list):
            raise ValueError(f"{self.path} is not a {SCHEMA} document")
        return value["rounds"]

    def add(self, raw: Any) -> list[dict[str, Any]]:
        finished = {**checked_round(raw), "at": datetime.now().astimezone().isoformat(timespec="seconds")}
        with self._lock:
            rounds = [finished, *self.read()]
            write_json_atomic(self.path, {"schema": SCHEMA, "rounds": rounds}, durable=True, indent=1)
        return rounds
