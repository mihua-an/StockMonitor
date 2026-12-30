"""Read-only archive of Rust B's intraday rule events (docs/system-architecture/02 section 5).

Rust B owns the events and appends every new or revised record to ``<analysis_events>/<trading_date>.jsonl`` under the
storage location (config/var_layout.json "storage"; Health passes the same folder to B as ``--events-dir``).
Readers keep the newest revision per event_id, so an update or a revocation replaces the earlier record instead of
listing it twice. Nothing here writes.
"""
from __future__ import annotations

import json
import os
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable
import logging
from service.platform.failure_record import record_failure
from service.market.shared.session_identity_contract import iso_trading_date

_failure_log = logging.getLogger(__name__)

# A last line without its newline in a file untouched this long is a write that never finished, not one in progress.
TORN_LINE_AFTER_S = 10.0



def default_root() -> Path:
    from config.storage_settings import storage_paths

    return storage_paths().analysis_events


class AnalysisEventArchive:
    # A day's file is parsed once per version (size + mtime) and kept for the few most recently read days: a
    # past day is not appended to any more, so re-reading it -- the tape's ARCHIVE view, 歷史回放 -- does not scan
    # the whole file again. Today's file changes, so its signature changes and it is parsed again.
    CACHE_DAYS = 8

    def __init__(self, root: Path | None = None) -> None:
        self.root = root or default_root()
        self._cache: OrderedDict[Path, tuple[tuple[int, int], list[dict[str, Any]], int]] = OrderedDict()
        self._lock = threading.Lock()
        # Each day's counts by its file's signature: a past day is parsed for them once.
        self._counts: dict[str, tuple[tuple[int, int], dict[str, int]]] = {}
        # Each day's model records (model_records) by its file's signature.
        self._model_days: dict[tuple[Path, frozenset[str]], tuple[tuple[int, int], list[tuple[str, int, dict[str, float]]]]] = {}
        # The damage last recorded for each file, by its signature: the event list and the counts parse the same file,
        # and a damaged line is recorded once per version of it, by whichever reads it first.
        self._damage_recorded: dict[Path, tuple[tuple[int, int], int]] = {}

    def _newest_revisions(self, path: Path, stat: os.stat_result,
                          keep: Callable[[dict[str, Any]], Any], codes: frozenset[str] | None = None) -> tuple[dict[str, tuple[int, int, Any]], int]:
        """Every event's newest revision in a day's file -- event_id -> (revision, line number, keep(record)) -- and how
        many lines were damaged (not JSON, not an object, no event_id). The line number is that of the kept revision: a
        later revision of an older event is as new as its line. A last line without its newline is one B is still
        writing while the file is fresh (not read yet); in a file untouched for longer it is a write that never
        finished, and counts as damage. `codes`: only these products' lines are decoded (and only theirs can be found
        damaged here); the damage of the whole file is recorded by the reads of all of it."""
        newest: dict[str, tuple[int, int, Any]] = {}
        damage: list[tuple[str, Exception]] = []
        marks = None if codes is None else tuple(f'"code":"{code}"' for code in codes)
        line_number = 0
        with path.open("r", encoding="utf-8") as handle:
            for line in handle:
                if not line.endswith("\n"):
                    if time.time() - stat.st_mtime > TORN_LINE_AFTER_S:
                        damage.append(("reading an analysis event archive", ValueError("its last line never finished")))
                    break
                if not line.strip():
                    continue
                line_number += 1
                if marks is not None and not any(mark in line for mark in marks):
                    continue
                try:
                    record = json.loads(line)
                except ValueError as exc:
                    damage.append(("decoding an analysis event archive line", exc))
                    continue
                event_id = str(record.get("event_id") or "") if isinstance(record, dict) else ""
                if not event_id:
                    damage.append(("reading an analysis event archive line", ValueError("no event_id")))
                    continue
                revision = int(record.get("revision") or 0)
                held = newest.get(event_id)
                if held is None or revision >= held[0]:
                    newest[event_id] = (revision, line_number, keep(record))
        if codes is not None:
            return newest, len(damage)
        recorded = ((stat.st_size, stat.st_mtime_ns), len(damage))
        with self._lock:
            first = self._damage_recorded.get(path) != recorded
            self._damage_recorded[path] = recorded
        if first:
            for context, exc in damage:
                record_failure(_failure_log, context, exc)
        return newest, len(damage)

    def _newest_first(self, path: Path) -> tuple[list[dict[str, Any]], int]:
        """The day's events newest first, and how many lines were damaged."""
        try:
            stat = path.stat()
        except FileNotFoundError:  # not an error: no archive for that day yet
            return [], 0
        signature = (stat.st_size, stat.st_mtime_ns)
        with self._lock:
            hit = self._cache.get(path)
            if hit and hit[0] == signature:
                self._cache.move_to_end(path)
                return hit[1], hit[2]
        newest, damaged = self._newest_revisions(path, stat, lambda record: record)
        events = [record for _revision, _line, record in sorted(newest.values(), key=lambda held: held[1], reverse=True)]
        with self._lock:
            self._cache[path] = (signature, events, damaged)
            self._cache.move_to_end(path)
            while len(self._cache) > self.CACHE_DAYS:
                self._cache.popitem(last=False)
        return events, damaged

    LIST_FIELDS = ("event_id", "event_origin", "revision", "state", "trading_date", "trigger_minute", "triggered_at_ns", "code", "name",
                   "label", "direction")

    @classmethod
    def list_record(cls, record: dict[str, Any]) -> dict[str, Any]:
        """What a list of events shows of one (資料中心's 事件): its identity, time, product and label, 量比 and each model's
        probability. A day's whole records are tens of megabytes."""
        predictions = record.get("model_predictions")
        return {**{key: record[key] for key in cls.LIST_FIELDS if key in record},
                "detail": {"volume_ratio": (record.get("detail") or {}).get("volume_ratio")},
                "model_predictions": {key: {"probability": entry.get("probability")} for key, entry in (predictions or {}).items()
                                      if isinstance(entry, dict)}}

    def counts(self, dates: list[str]) -> dict[str, dict[str, int]]:
        """The named days' number of events, how many of them point up and down, and of how many products; a day without
        an archive is absent. A day's records are read one at a time and only what is counted is kept (a day's archive
        can be tens of megabytes), so this never fills the cache the event list reads from."""
        out: dict[str, dict[str, int]] = {}
        for date_text in {iso_trading_date(str(date).strip()) for date in dates}:
            path = self.root / f"{date_text}.jsonl"
            try:
                stat = path.stat()
            except FileNotFoundError:  # not an error: no archive for that day
                continue
            signature = (stat.st_size, stat.st_mtime_ns)
            held = self._counts.get(date_text)
            if held is None or held[0] != signature:
                held = (signature, self._count_day(path, stat))
                self._counts[date_text] = held
            out[date_text] = held[1]
        return out

    def _count_day(self, path: Path, stat: os.stat_result) -> dict[str, int]:
        # What is counted of each event's newest revision; a revoked event is not one (as the event list shows it,
        # ui/renderer/js/core/event_feed_format.js).
        newest, _damaged = self._newest_revisions(
            path, stat, lambda record: (record.get("state") == "REVOKED", str(record.get("direction") or ""), str(record.get("code") or "")))
        shown = [(direction, code) for _revision, _line, (revoked, direction, code) in newest.values() if not revoked]
        return {"events": len(shown), "up": sum(d == "up" for d, _ in shown), "down": sum(d == "down" for d, _ in shown),
                "codes": len({code for _, code in shown})}

    def day_signature(self, date_text: str) -> tuple[int, int] | None:
        """The state of a day's archive: another one once something was written to it. None: there is none."""
        try:
            stat = (self.root / f"{iso_trading_date(date_text)}.jsonl").stat()
        except FileNotFoundError:  # not an error: no archive for that day
            return None
        return stat.st_size, stat.st_mtime_ns

    def model_records(self, date_text: str, codes: frozenset[str]) -> list[tuple[str, int, dict[str, float]]]:
        """What the model said of `codes` when each of their events of a day triggered: (code, minute, slot ->
        probability). A day's archive holds every product's revisions, so only these products' lines are decoded."""
        path = self.root / f"{iso_trading_date(date_text)}.jsonl"
        try:
            stat = path.stat()
        except FileNotFoundError:  # not an error: no archive for that day
            return []
        key, signature = (path, codes), (stat.st_size, stat.st_mtime_ns)
        held = self._model_days.get(key)
        if held is None or held[0] != signature:
            newest, _damaged = self._newest_revisions(path, stat, lambda record: (
                str(record.get("code") or ""), record.get("trigger_minute"),
                {slot: float(entry["probability"]) for slot, entry in (record.get("model_predictions") or {}).items()
                 if isinstance(entry, dict) and entry.get("probability") is not None}), codes)
            held = (signature, [(code, int(minute), slots) for _revision, _line, (code, minute, slots) in newest.values()
                                if slots and minute is not None])
            self._model_days[key] = held
        return held[1]

    def read(self, date_text: str, limit: int | None = None) -> dict[str, Any]:
        """One trading day's events: all of them, or the newest `limit` for a view that shows only the latest (the live
        tape's ARCHIVE). A page that shows the day (資料中心's 事件, 歷史回放) names no limit: a bound it chose would
        drop the day's earliest events. ValueError for a value that is not a trading date: it becomes a file name
        (`?date=../x` would read a sibling .jsonl outside the events directory)."""
        date_text = iso_trading_date(str(date_text or "").strip())
        root = self.root.resolve()
        path = (root / f"{date_text}.jsonl").resolve()
        if path.parent != root:
            return {"ok": False, "error": "INVALID_DATE", "date": None, "events": [], "count": 0,
                    "authority": "analysis_runtime", "source": "analysis_event_archive"}
        # Newest first, like the live tape.
        events, damaged = self._newest_first(path)
        if limit is not None:
            events = events[:max(1, int(limit))]
        # Whether B wrote this day's archive at all: a day archived with no events is not a missing archive. Damaged
        # lines say the events read are not all the day had.
        return {"ok": True, "date": date_text, "events": events, "count": len(events), "archived": path.is_file(),
                "damaged_lines": damaged, "authority": "analysis_runtime", "source": "analysis_event_archive"}
