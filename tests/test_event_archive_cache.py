"""A past day's event file is parsed once per version, not on every read."""
from __future__ import annotations

import json

from service.market.projection.analysis_event_archive import AnalysisEventArchive


def test_a_day_is_parsed_once_until_its_file_changes(tmp_path, monkeypatch):
    day = tmp_path / "2026-10-08.jsonl"
    day.write_text("\n".join(json.dumps({"event_id": f"e{i}", "revision": 1}) for i in range(3)) + "\n", encoding="utf-8")
    archive = AnalysisEventArchive(tmp_path)
    opened = []
    real_open = type(day).open
    monkeypatch.setattr(type(day), "open", lambda self, *a, **k: opened.append(self.name) or real_open(self, *a, **k))
    assert [e["event_id"] for e in archive.read("2026-10-08")["events"]] == ["e2", "e1", "e0"]
    assert archive.read("2026-10-08", limit=1)["events"][0]["event_id"] == "e2"
    assert opened == ["2026-10-08.jsonl"], "the second read is served from the parsed day"
    with day.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"event_id": "e1", "revision": 2, "state": "REVOKED"}) + "\n")
    events = archive.read("2026-10-08")["events"]
    assert {e["event_id"]: e.get("state") for e in events}["e1"] == "REVOKED", "a changed file is parsed again"


def test_damaged_lines_make_the_day_partial_never_complete(tmp_path):
    """A line that is not JSON or has no event_id is damage: the day is not served as a complete archive (an empty
    one read as "no events that day"). A last line still being written is not damage while the file is fresh."""
    import os
    import time

    day = tmp_path / "2026-10-08.jsonl"
    day.write_text(json.dumps({"event_id": "e0", "revision": 1}) + "\n" + "{torn\n" + json.dumps({"no_id": 1}) + "\n",
                   encoding="utf-8")
    payload = AnalysisEventArchive(tmp_path).read("2026-10-08")
    assert [e["event_id"] for e in payload["events"]] == ["e0"] and payload["damaged_lines"] == 2

    fresh = tmp_path / "2026-10-09.jsonl"
    fresh.write_text(json.dumps({"event_id": "e0"}) + "\n" + '{"event_id": "e1"', encoding="utf-8")
    assert AnalysisEventArchive(tmp_path).read("2026-10-09")["damaged_lines"] == 0, "the line being appended now"
    old = time.time() - 60
    os.utime(fresh, (old, old))
    assert AnalysisEventArchive(tmp_path).read("2026-10-09")["damaged_lines"] == 1, "a last line that never finished"

    assert payload["archived"] is True


def test_a_later_revision_of_an_older_event_is_listed_as_new_as_its_line(tmp_path):
    """R13-29: A1, B1, A2 reads A, B -- A's newest revision is the newest line."""
    day = tmp_path / "2026-10-08.jsonl"
    day.write_text("".join(json.dumps(record) + "\n" for record in (
        {"event_id": "A", "revision": 1}, {"event_id": "B", "revision": 1}, {"event_id": "A", "revision": 2})),
        encoding="utf-8")
    events = AnalysisEventArchive(tmp_path).read("2026-10-08")["events"]
    assert [(e["event_id"], e["revision"]) for e in events] == [("A", 2), ("B", 1)]


def test_every_archived_days_counts_are_its_newest_revisions(tmp_path):
    import json

    def record(event_id, direction, code, revision=1):
        return json.dumps({"event_id": event_id, "direction": direction, "code": code, "revision": revision}) + "\n"

    archive = AnalysisEventArchive(tmp_path)
    (tmp_path / "2026-11-23.jsonl").write_text(record("a", "up", "2330") + record("b", "down", "2330") + record("a", "down", "2330", 2), encoding="utf-8")
    (tmp_path / "2026-11-24.jsonl").write_text(record("c", "up", "2303"), encoding="utf-8")
    (tmp_path / "notes.jsonl").write_text("x\n", encoding="utf-8")
    days = ["2026-11-23", "2026-11-24", "2026-11-25"]
    assert archive.counts(days) == {"2026-11-23": {"events": 2, "up": 0, "down": 2, "codes": 1},
                                "2026-11-24": {"events": 1, "up": 1, "down": 0, "codes": 1}}
    assert not archive._cache, "counting keeps no day's events"
    # Only a day whose file changed is read again; a revoked event is none.
    parsed = []
    count_day = archive._count_day
    archive._count_day = lambda path, stat: parsed.append(path.stem) or count_day(path, stat)
    revoked = json.dumps({"event_id": "c", "direction": "up", "code": "2303", "revision": 2, "state": "REVOKED"}) + "\n"
    (tmp_path / "2026-11-24.jsonl").write_text(record("c", "up", "2303") + record("d", "up", "2317") + revoked, encoding="utf-8")
    assert archive.counts(days)["2026-11-24"] == {"events": 1, "up": 1, "down": 0, "codes": 1}
    assert parsed == ["2026-11-24"]


def test_a_list_takes_only_what_it_shows_of_an_event():
    record = {"event_id": "a", "revision": 2, "code": "2330", "label": "1分急拉", "direction": "up", "trigger_minute": 601, "as_of_ns": "1",
              "detail": {"volume_ratio": 2.4, "window": 1}, "model_predictions": {"3m_up": {"probability": 0.7, "model_id": "m"}, "bad": None}}
    assert AnalysisEventArchive.list_record(record) == {
        "event_id": "a", "revision": 2, "code": "2330", "label": "1分急拉", "direction": "up", "trigger_minute": 601,
        "detail": {"volume_ratio": 2.4}, "model_predictions": {"3m_up": {"probability": 0.7}}}


def test_a_day_is_read_whole_unless_a_view_asks_for_its_newest(tmp_path):
    """資料中心's 事件 and 歷史回放 read the same day and name no limit: a bound either chose kept only the newest and
    dropped the day's early events (5000 of 11-23's 6,501 in 回放)."""
    day = tmp_path / "2026-11-23.jsonl"
    day.write_text("".join(json.dumps({"event_id": f"e{i}", "revision": 1}) + "\n" for i in range(6501)), encoding="utf-8")
    archive = AnalysisEventArchive(tmp_path)
    whole = archive.read("2026-11-23")["events"]
    assert len(whole) == 6501 and whole[-1]["event_id"] == "e0", "the day's first event is read"
    assert [e["event_id"] for e in archive.read("2026-11-23", limit=2)["events"]] == ["e6500", "e6499"]


def test_the_route_reads_the_whole_day_when_no_limit_is_named(tmp_path):
    from fastapi import FastAPI
    import api.routes.market_routes as module
    from tests.asgi_client import AsgiClient

    (tmp_path / "2026-11-23.jsonl").write_text("".join(json.dumps({"event_id": f"e{i}", "revision": 1}) + "\n" for i in range(700)),
                                               encoding="utf-8")
    app = FastAPI()
    app.include_router(module.create_market_router(module.MarketRouteDependencies(None, None, None, AnalysisEventArchive(tmp_path))))
    with AsgiClient(app) as client:
        assert client.get("/api/monitor/events?date=2026-11-23&view=list").json()["count"] == 700
        assert client.get("/api/monitor/events?date=2026-11-23&limit=600").json()["count"] == 600


def test_counting_a_day_records_its_damage_once_with_the_list(tmp_path, monkeypatch):
    """The counts read the day the same way the list does: a damaged line is recorded (R4) even when only the counts
    are read, and once per version of the file, not again by the list; a revoked event is no event in either."""
    import service.market.projection.analysis_event_archive as module

    recorded = []
    monkeypatch.setattr(module, "record_failure", lambda log, what, exc=None, **kw: recorded.append(what))
    day = tmp_path / "2026-11-23.jsonl"
    day.write_text(json.dumps({"event_id": "a", "direction": "up", "code": "2330", "revision": 1}) + "\n" + "{torn\n"
                   + json.dumps({"event_id": "b", "direction": "down", "code": "2303", "revision": 1}) + "\n"
                   + json.dumps({"event_id": "b", "revision": 2, "state": "REVOKED"}) + "\n", encoding="utf-8")
    archive = AnalysisEventArchive(tmp_path)
    assert archive.counts(["2026-11-23"])["2026-11-23"] == {"events": 1, "up": 1, "down": 0, "codes": 1}
    assert recorded == ["decoding an analysis event archive line"], "the counts alone record the damaged line"
    payload = archive.read("2026-11-23")
    assert payload["damaged_lines"] == 1 and [e["event_id"] for e in payload["events"]] == ["b", "a"]
    assert len(recorded) == 1, "the list reading the same version records it no second time"
    with day.open("a", encoding="utf-8") as handle:
        handle.write("not json\n")
    archive.read("2026-11-23")
    assert len(recorded) == 3, "a changed file's damage is recorded again"


def test_the_model_records_are_the_asked_products_newest_revisions(tmp_path):
    def line(event, revision, code, probability):
        return json.dumps({"event_id": event, "revision": revision, "code": code, "trigger_minute": 550,
                           "model_predictions": {"5m_up": {"probability": probability}, "5m_down": None}}, separators=(",", ":"))
    (tmp_path / "2026-10-15.jsonl").write_text("\n".join([line("a", 1, "2317", 0.1), line("a", 2, "2317", 0.2), line("b", 1, "2330", 0.3)]) + "\n", encoding="utf-8")
    archive = AnalysisEventArchive(tmp_path)
    assert archive.model_records("2026-10-15", frozenset({"2317"})) == [("2317", 550, {"5m_up": 0.2})]
    assert archive.model_records("2026-10-14", frozenset({"2317"})) == []
    assert archive.day_signature("2026-10-14") is None and archive.day_signature("2026-10-15") == archive.day_signature("2026-10-15") is not None
