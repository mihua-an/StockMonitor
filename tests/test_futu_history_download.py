"""個股走勢's earlier US K bars (service/market/futu/history_download.py): what is asked of OpenD, how its bars become the
store's dates, and the states a chart waits on."""
from __future__ import annotations

import json
import threading
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from api.routes.history_routes import HistoryRouteDependencies, create_history_router
from backend.futu.routes import FutuRouteDependencies, create_futu_router
from config import kbar_retention_settings
from service.market.futu.history_download import FutuKBarDownloads, minute_days
from service.platform.http.errors import ValidationError

pandas = pytest.importorskip("pandas")

SDK = SimpleNamespace(KLType=SimpleNamespace(K_1M="K_1M", K_DAY="K_DAY"), AuType=SimpleNamespace(NONE="None"), Session=SimpleNamespace(ALL="ALL"))
# Wednesday 2026-12-23 in New York.
NOW = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def retention_clock(monkeypatch, tmp_path):
    """Taipei's date at NOW, and no saved retention: the contract's months."""
    monkeypatch.setattr("config.config_revisions.config_root", lambda: tmp_path / "config")
    monkeypatch.setattr(kbar_retention_settings, "_taipei_today", lambda: date(2026, 12, 23))


def write_kbars(root, code, sessions):
    path = root / "source=futu" / "market=US" / f"{code}.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"schema": "kbar-code-v2", "sessions": sessions}), encoding="utf-8")


def frame(rows):
    return pandas.DataFrame(rows, columns=["time_key", "open", "high", "low", "close", "volume"])


class OpenD:
    """Daily bars on the weekdays from `listed`, and two minutes (04:00 and 23:59) on every calendar day but Saturdays."""

    def __init__(self, *, listed="2020-01-01", remaining=5, counted=()):
        self.listed, self.remaining, self.counted, self.asked = listed, remaining, counted, []

    def __call__(self, context, method, *args, **query):
        assert context == "context"
        if method == "get_history_kl_quota":
            return 1, self.remaining, [{"code": code} for code in self.counted]
        self.asked.append((query["ktype"], query["start"], query["end"]))
        assert query["autype"] == "None" and query["max_count"] is None
        day, last = (datetime.fromisoformat(query[name]) for name in ("start", "end"))
        rows = []
        while day <= last:
            if day.date().isoformat() >= self.listed:
                if query["ktype"] == "K_DAY":
                    if day.weekday() < 5:
                        rows.append([f"{day:%Y-%m-%d} 00:00:00", 10.0, 12.0, 9.0, 11.0, 500])
                elif day.weekday() != 5 and day < last:
                    rows.append([f"{day:%Y-%m-%d} 04:01:00", 1.0, 2.0, 0.5, 1.5, 7])
                    rows.append([f"{day + timedelta(days=1):%Y-%m-%d} 00:00:00", 2.0, 2.0, 2.0, 2.0, 3])
            day += timedelta(days=1)
        return frame(rows)


def downloads(tmp_path, opend, connection=("context", SDK)):
    written = []

    def run(_root, payload):
        written.append(payload)
        return {"ok": True}
    return FutuKBarDownloads(opend, lambda: connection, store_root=lambda: tmp_path, import_runner=run, now=lambda: NOW), written


def finished(jobs, code, before):
    assert jobs.request(code, before)["state"] == "RUNNING"
    for thread in threading.enumerate():
        if thread.name == f"futu-kbar-older-{code}":
            thread.join(10)
    return jobs.status(code)


def test_a_bar_is_filed_under_the_minute_it_covers():
    days = minute_days(frame([["2026-12-21 00:01:00", 1, 1, 1, 1, 1], ["2026-12-21 09:31:00", 1, 1, 1, 1, 1], ["2026-12-22 00:00:00", 1, 1, 1, 1, 1],
                              ["2026-12-22 00:01:00", 1, 1, 1, 1, 1]]), "2026-12-21", "2026-12-21")
    assert {day: [row[0] for row in rows] for day, rows in days.items()} == {"2026-12-21": [0, 570, 1439]}, "the 00:00 label is the day before's last minute"


def test_a_page_is_the_trading_days_before_the_date_and_the_gaps_after_it(tmp_path):
    held = {day: {"1": [[570, 1.0, 1.0, 1.0, 1.0, 1.0]]} for day in ("2026-12-14", "2026-12-17", "2026-12-21")}
    write_kbars(tmp_path, "US.AAPL", {"FULL": {"daily": {}, "intraday": held}})
    opend = OpenD(remaining=0, counted=("US.AAPL",))
    jobs, written = downloads(tmp_path, opend)
    status = finished(jobs, "US.AAPL", "2026-12-14")
    assert status["state"] == "DONE" and status["end_date"] == "2026-12-22"
    minutes = [query[1:] for query in opend.asked if query[0] == "K_1M"]
    assert minutes == [("2026-11-14 00:00:00", "2026-12-12 00:00:00"), ("2026-12-15 00:00:00", "2026-12-17 00:00:00"),
                       ("2026-12-18 00:00:00", "2026-12-19 00:00:00"), ("2026-12-22 00:00:00", "2026-12-23 00:00:00")], "today is never asked for"
    days = {day["date"]: day for day in written[0]["days"]}
    assert days["2026-12-11"]["daily"] == [10.0, 12.0, 9.0, 11.0, 500.0] and [row[0] for row in days["2026-12-11"]["minutes"]] == [240, 1439]
    assert days["2026-11-15"]["minutes"] and "daily" not in days["2026-11-15"], "a Sunday evening has no daily bar"
    assert days["2023-05-01"]["minutes"] == [] and days["2023-05-01"]["daily"], "daily bars reach back years"
    assert "2026-12-23" not in days


def test_the_oldest_date_asked_for_is_one_the_store_keeps(tmp_path, monkeypatch):
    """Rust B ages every market against Taipei's date: a day New York's yesterday would still reach came back and was
    dropped, then asked for again at every scroll."""
    monkeypatch.setattr(kbar_retention_settings, "_taipei_today", lambda: date(2026, 12, 24))
    opend = OpenD()
    jobs, _ = downloads(tmp_path, opend)
    assert finished(jobs, "US.AAPL", "2026-01-28")["state"] == "DONE"
    minutes = [query[1] for query in opend.asked if query[0] == "K_1M"]
    assert minutes[0] == "2026-01-24 00:00:00", "11 months before Taipei's 2026-12-24; Friday 01-23 is past every tier"


def test_nothing_before_the_first_listed_day_is_the_end(tmp_path):
    jobs, written = downloads(tmp_path, OpenD(listed="2026-12-14"))
    assert finished(jobs, "US.NEW", "2026-12-14")["state"] == "END" and written == []


def test_a_crypto_reads_every_calendar_day_and_no_daily_bar(tmp_path):
    opend = OpenD()
    jobs, written = downloads(tmp_path, opend)
    assert finished(jobs, "CC.BTCUSD", "2026-12-20")["state"] == "DONE"
    assert opend.asked == [("K_1M", "2026-11-30 00:00:00", "2026-12-23 00:00:00")]
    assert all("daily" not in day for day in written[0]["days"]), "Rust B folds it from the minutes"
    assert finished(downloads(tmp_path, OpenD(listed="2026-12-20"))[0], "CC.BTCUSD", "2026-12-20")["state"] == "END"


def test_a_spent_quota_stops_only_a_product_not_counted_yet(tmp_path):
    opend = OpenD(remaining=0)
    assert finished(downloads(tmp_path, opend)[0], "US.MU", "2026-12-14")["state"] == "QUOTA_FULL" and opend.asked == []


def test_a_failure_is_recorded_and_may_be_asked_again(tmp_path, caplog):
    jobs, _ = downloads(tmp_path, OpenD(), connection=(None, None))
    status = finished(jobs, "US.MU", "2026-12-14")
    assert status["state"] == "FAILED" and "OpenD" in status["error"]
    assert any("earlier K bars of US.MU" in record.getMessage() for record in caplog.records)
    assert jobs.request("US.MU", "2026-12-14")["state"] == "RUNNING"


def test_a_running_download_is_joined(tmp_path):
    release, opend = threading.Event(), OpenD()
    jobs, written = downloads(tmp_path, lambda *a, **k: (release.wait(10), opend(*a, **k))[1])
    assert jobs.request("US.MU", "2026-12-14")["state"] == "RUNNING"
    release.set()
    finished_state = finished(jobs, "US.MU", "2026-12-14")["state"]
    assert finished_state == "DONE" and len(written) <= 2


def test_the_daemon_routes_take_only_opends_markets():
    asked = []
    service = SimpleNamespace(kbar_downloads=SimpleNamespace(request=lambda *a: asked.append(a) or {"ok": True}, status=lambda code: {"code": code}))
    router = create_futu_router(FutuRouteDependencies(runtime=SimpleNamespace(service=service), daemon_health=dict))
    post, get = (next(r.endpoint for r in router.routes if r.path == "/v1/futu/kbars/older" and m in r.methods) for m in ("POST", "GET"))
    assert post({"code": "us.aapl", "before": "2026-12-14"}) == {"ok": True} and asked == [("US.AAPL", "2026-12-14")]
    assert get(code="CC.BTCUSD") == {"code": "CC.BTCUSD"}
    for body in ({"code": "2330", "before": "2026-12-14"}, {"code": "US.AAPL", "before": "x"}, {"code": "US.../..", "before": "2026-12-14"}):
        with pytest.raises(ValidationError):
            post(body)


def test_the_chart_route_asks_the_markets_own_provider():
    calls = []
    futu = SimpleNamespace(post_json=lambda path, body: calls.append(("POST", path, body)) or {"ok": True},
                           get_json=lambda path, params: calls.append(("GET", path, params)) or {"ok": True})
    shioaji = SimpleNamespace(app=SimpleNamespace(request_older_kbars=lambda *a: calls.append(a) or {"ok": True}))
    router = create_history_router(HistoryRouteDependencies(runtime=shioaji, futu=futu, replay=None, account=None))
    post, get = (next(r.endpoint for r in router.routes if r.path == "/api/history/kline/older" and m in r.methods) for m in ("POST", "GET"))
    post({"code": "US.AAPL", "market": "US", "before": "2026-12-14"})
    get(code="US.AAPL", market="US")
    post({"code": "2330", "market": "STK", "before": "2026-12-14"})
    assert calls == [("POST", "/v1/futu/kbars/older", {"code": "US.AAPL", "before": "2026-12-14"}),
                     ("GET", "/v1/futu/kbars/older", {"code": "US.AAPL"}), ("2330", "2026-12-14")]
