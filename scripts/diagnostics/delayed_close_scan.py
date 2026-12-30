"""Read-only: the stored TW stock partitions whose closing match was delayed (13:33) and what each store holds of it.

    python -m scripts.diagnostics.delayed_close_scan <data root> [--from YYYY-MM-DD] [--to YYYY-MM-DD]

A stock whose closing auction is extended matches at 13:33 (config/trading_sessions.json, the first print instant after
the last trading minute). For each such partition: the stored flags of that print, whether the broker's 14:30 copy of
it is still in the partition, and the day's close and volume in the K-bar store and in the daily summary, which must
be the closing match's. A partition with prints at other minutes between the close and 14:30 is no delayed close and is
listed apart (`unexpected`). Exit code 1 when a partition holds a wrong
flag, a copy or another day's close and volume; 2 when a file could not be read.
"""
from __future__ import annotations

import argparse
import json
import sys
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from service.market.history.rust_historical_store_reader import events_file, open_events

ROOT = Path(__file__).resolve().parents[2]
NEWLINE = bytes([10])
MINUTE_NS = 60_000_000_000
TAIPEI_NS = 8 * 60 * MINUTE_NS


def closing_minutes() -> tuple[int, int]:
    """The stock session's last trading minute and its delayed closing match minute."""
    sessions = json.loads((ROOT / "config" / "trading_sessions.json").read_text(encoding="utf-8"))
    day = sessions["markets"]["shioaji|STK"][0]
    close = max(end for _, end in day["intervals"])
    return close, min(instant for instant in day["print_instants"] if instant > close)


def local_minute(exchange_ts_ns: int) -> int:
    return (exchange_ts_ns + TAIPEI_NS) // MINUTE_NS % 1440


def tail_events(partition: Path, close: int) -> list[dict]:
    """The events at the end of the partition, back to the newest live one before the closing minute."""
    with open_events(partition) as handle:
        data = handle.read()
    events: list[dict] = []
    end = len(data)
    while end > 0:
        start = data.rfind(NEWLINE, 0, end) + 1
        line, end = data[start:end], start - 1
        if not line.strip():
            continue
        event = json.loads(line)
        events.append(event)
        backfill = (event.get("flags") or {}).get("backfill")
        if event["exchange_ts_ns"] > 0 and not backfill and local_minute(event["exchange_ts_ns"]) < close:
            break
    return events


def scan(partition: Path, close: int, delayed: int) -> dict | None:
    prints = [e["payload"] for e in tail_events(partition, close)
              if e["payload"]["kind"] == "trade" and not e["payload"].get("simtrade") and local_minute(e["exchange_ts_ns"]) > close]
    match = next((p for p in prints if p["minute"] == delayed), None)
    between = sorted({p["minute"] for p in prints if close < p["minute"] < 870 and p["minute"] != delayed})
    if match is None and not between:
        return None
    row = {"code": partition.name, "date": partition.parents[1].name.split("=")[1], "other_minutes": between,
           "bytes_on_disk": events_file(partition).stat().st_size}
    if match is not None:
        same = [p for p in prints if p is not match and all(p[k] == match[k] for k in ("price", "volume", "total_volume"))]
        row |= {"price": match["price"] / 10_000, "lots": match["volume"], "total": match["total_volume"], "copies": len(same),
                "auction": bool(match.get("auction")), "after_hours": bool(match.get("after_hours"))}
    return row


def stored_day(root: Path, code: str, date: str) -> dict:
    """The close and volume of the day in the K-bar store and in the daily summary (None: the store has no such day)."""
    bars = root / "kbars" / "source=shioaji" / "market=STK" / f"{code}.json"
    summary = root / "model" / "daily_summary" / "source=shioaji" / "market=STK" / f"trading_date={date}" / "session=DAY.json"
    out: dict = {"kbar": None, "summary": None}
    if bars.is_file():
        bar = json.loads(bars.read_text(encoding="utf-8"))["sessions"]["DAY"]["daily"].get(date)
        out["kbar"] = bar and [bar[3], bar[4]]
    if summary.is_file():
        row = json.loads(summary.read_text(encoding="utf-8"))["codes"].get(code)
        out["summary"] = row and [row.get("close"), row.get("volume")]
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("root", type=Path)
    parser.add_argument("--from", dest="first", default="")
    parser.add_argument("--to", dest="last", default="9999")
    args = parser.parse_args()
    close, delayed = closing_minutes()
    days = [d for d in sorted((args.root / "source=shioaji" / "market=STK").glob("trading_date=*"))
            if args.first <= d.name.split("=")[1] <= args.last]
    partitions = [p for d in days for p in sorted((d / "session=DAY").iterdir()) if events_file(p)]
    unread: list[str] = []

    def one(partition: Path):
        try:
            return scan(partition, close, delayed)
        except (OSError, EOFError, zlib.error, ValueError, KeyError) as error:
            print(f"unread: {partition}: {type(error).__name__}: {error}", file=sys.stderr)
            unread.append(str(partition))
            return None

    with ThreadPoolExecutor(8) as pool:
        found = [row for row in pool.map(one, partitions) if row]
    rows = [row for row in found if not row["other_minutes"]]
    unexpected = [{key: row[key] for key in ("code", "date", "other_minutes")} for row in found if row["other_minutes"]]
    for row in rows:
        row |= stored_day(args.root, row["code"], row["date"])
        row["wrong"] = [name for name, bad in (
            ("flag", not row["auction"] or row["after_hours"]),
            ("copy", bool(row["copies"])),
            ("kbar", row["kbar"] is not None and row["kbar"] != [row["price"], row["total"]]),
            ("summary", row["summary"] is not None and row["summary"] != [row["price"], row["total"]]),
        ) if bad]
        print(json.dumps(row, ensure_ascii=False))
    print(json.dumps({"days": [d.name.split("=")[1] for d in days], "partitions": len(partitions), "delayed": len(rows),
                      "wrong": sum(bool(r["wrong"]) for r in rows), "unexpected": unexpected, "unread": unread}, ensure_ascii=False))
    return 2 if unread else int(any(r["wrong"] for r in rows))


if __name__ == "__main__":
    raise SystemExit(main())
