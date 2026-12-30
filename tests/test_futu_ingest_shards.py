"""The Futu provider's ingest shards: every row of a code goes through one shard in order, the shards are one provider to
Market Runtime, and nothing is lost without a record -- a full queue is reported, a dead shard ends the provider."""
from __future__ import annotations

import pickle
import subprocess
import sys
import threading
import time
from collections import defaultdict
from types import SimpleNamespace

import pytest

from service.market.futu.callback import FutuThinCallbackAdapter
from service.market.futu.ingest_shards import SHARD_SCRIPT, FutuIngestShards, ShardedFutuCallbackAdapter, ShardPlan
from service.market.shared.rust_live import BATCH_MAX, RustLiveEvent
from tests.synthetic_runtime import FUTU_TOKEN, RuntimeProcess

CODES = ["US.NVDA", "US.MU", "US.AAPL", "US.TSM", "US.QQQ"]


def _wait(condition, what: str, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, f"timed out: {what}"
        time.sleep(0.02)


def _tick(code: str, i: int) -> dict:
    return {"code": code, "time": f"2026-12-22 10:{i // 60000:02d}:{i // 1000 % 60:02d}.{i % 1000:03d}", "price": 100 + i % 7, "volume": 10,
            "turnover": 1000.0, "ticker_direction": "BUY", "sequence": 9_000_000 + i, "type": "AUTO_MATCH"}


class Provider:
    """The daemon's side: the shards and the adapter OpenD's handlers call, against a real Market Runtime."""

    def __init__(self, url: str, **kwargs) -> None:
        self.generation = 1
        self.failed: list[str] = []
        self.seen: dict[tuple[str, str], int] = defaultdict(int)
        self.sink = FutuIngestShards(url=url, token=FUTU_TOKEN, on_failed=self.failed.append, **kwargs)
        self.adapter = ShardedFutuCallbackAdapter(self.sink, generation=lambda: self.generation, observe=self._observe)

    def _observe(self, code, kind, count):
        self.seen[(code, kind)] += count

    def settled(self, events: int) -> bool:
        stats = self.sink.stats()
        return stats["acked"] >= events and stats["queue_depth"] == 0


@pytest.fixture
def runtime(tmp_path):
    with RuntimeProcess(tmp_path / "wal") as process:
        yield process


@pytest.fixture
def provider(runtime):
    made = Provider(runtime.url)
    made.sink.start()
    yield made
    made.sink.close(timeout=1.5)


def test_events_of_every_code_arrive_in_order_through_one_shard_each(provider, runtime):
    for i in range(0, 3000, 5):
        provider.adapter._publish("trade", [_tick(code, i + n) for n, code in enumerate(CODES)])
    _wait(lambda: provider.settled(3000), "every trade acknowledged")
    stats = provider.sink.stats()
    # A rejects a sequence that is not newer than the code's last one: none rejected is order kept.
    assert (stats["accepted"], stats["acked"], stats["rejected"], stats["dropped"]) == (3000, 3000, 0, 0)
    assert dict(provider.seen) == {(code, "trade"): 600 for code in CODES}, "lane evidence reaches the daemon"
    placed = [code for shard in stats["shards"] for code in shard["codes"]]
    assert sorted(placed) == sorted(CODES), "a code is on one shard"
    assert all(shard["acked"] for shard in stats["shards"]), "every shard delivered"
    assert len({shard["pid"] for shard in stats["shards"]}) == 3
    assert "is a new process" not in runtime.stderr_tail(), "the shards are one provider process to Market Runtime"


def test_reference_and_earlier_minutes_follow_the_code_and_answer_the_caller(provider):
    verdicts: list[tuple[bool, str | None]] = []
    assert provider.adapter.publish_reference("US.NVDA", "2026-12-22", {"prev_close": 1_000_000, "name": "NVDA"},
                                              lambda ok, why: verdicts.append((ok, why)))
    _wait(lambda: verdicts, "Market Runtime's answer to the reference")
    assert verdicts == [(True, None)]
    rows = [{"time": f"2026-12-22 10:{m:02d}:00", "cur_price": 100.0, "avg_price": 100.0, "volume": 5, "turnover": 500.0} for m in range(1, 6)]
    published = provider.adapter.publish_minute_backfill("US.NVDA", rows, 2_000_000_000_000_000_000)
    assert published == (5, 0)


def test_a_bad_row_is_counted_in_the_daemon_and_the_rest_delivered(provider):
    provider.adapter._publish("trade", [_tick("US.MU", 1), {**_tick("US.MU", 2), "price": "x"}, {"price": 1}, _tick("US.MU", 3)])
    _wait(lambda: provider.settled(2), "the two good rows")
    snapshot = provider.adapter.snapshot()
    assert snapshot["rejected"] == 2
    assert snapshot["rejections_by_reason"] == {"trade.missing_code": 1, "trade.invalid_price": 1}


def test_close_delivers_what_was_admitted_and_the_processes_end(runtime):
    provider = Provider(runtime.url)
    provider.sink.start()
    _wait(lambda: all(s["reported_seconds_ago"] is not None for s in provider.sink.stats()["shards"]), "the shards are up")
    provider.adapter._publish("trade", [_tick(code, i) for i in range(400) for code in CODES])
    receipt = provider.sink.close(timeout=5.0)
    assert receipt["ok"], receipt
    assert receipt["acked"] == 2000
    assert provider.sink.shard_pids() == []
    assert provider.failed == [], "a shard that was closed did not fail"
    assert provider.adapter._publish("trade", [_tick("US.MU", 9000)])["accepted"] == 0
    assert provider.sink.stats()["refused_after_stop"] == 1


def test_a_shard_that_ends_ends_the_provider_once(provider):
    _wait(lambda: all(s["reported_seconds_ago"] is not None for s in provider.sink.stats()["shards"]), "the shards are up")
    provider.sink._shards[1].process.kill()
    _wait(lambda: provider.failed, "the failure is told")
    provider.sink._shards[2].process.kill()
    time.sleep(0.3)
    assert len(provider.failed) == 1 and "shard 1 ended" in provider.failed[0]
    stats = provider.sink.stats()
    assert stats["accepting"] is False and "shard 1 ended" in stats["last_error"]
    with pytest.raises(RuntimeError, match="shard 1 ended"):
        provider.adapter.publish_minute_backfill("US.MU", [], 1)


def test_a_shard_ends_when_the_daemon_is_gone():
    shard = subprocess.Popen([sys.executable, str(SHARD_SCRIPT)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    pickle.dump([("start", {"url": "ws://127.0.0.1:9/live", "token": FUTU_TOKEN, "instance": "i", "capacity": 1024})], shard.stdin)
    shard.stdin.flush()
    time.sleep(1.5)
    assert shard.poll() is None, "running while the daemon is there"
    shard.stdin.close()
    assert shard.wait(timeout=5.0) == 1


def test_market_runtime_restart_loses_nothing_and_is_no_provider_restart(tmp_path):
    first = RuntimeProcess(tmp_path / "wal")
    with first:
        provider = Provider(first.url)
        provider.sink.start()
        provider.adapter._publish("trade", [_tick(code, i) for i in range(200) for code in CODES])
        _wait(lambda: provider.settled(1000), "the first events")
    try:
        provider.adapter._publish("trade", [_tick(code, 200 + i) for i in range(200) for code in CODES])
        second = RuntimeProcess(tmp_path / "wal")
        second.port = first.port
        with second:
            _wait(lambda: provider.settled(2000), "the events held while Market Runtime was away", timeout=25.0)
            stats = provider.sink.stats()
            assert (stats["acked"], stats["rejected"], stats["dropped"]) == (2000, 0, 0)
            assert "is a new process" not in second.stderr_tail()
    finally:
        provider.sink.close(timeout=0.5)


def test_rows_that_do_not_fit_are_dropped_counted_and_reported_as_a_gap():
    reported = []
    control = SimpleNamespace(evidence=None, instance="i", report_dropped=lambda *a: reported.append(a),
                              stats=lambda: {"missing_exchange_time": {}, "last_missing_time": None, "last_rejection": None, "last_error": None})
    sink = FutuIngestShards(control=control, shards=1, queue_rows=2)       # never started: nothing takes the rows
    adapter = ShardedFutuCallbackAdapter(sink, generation=lambda: 1)
    result = adapter._publish("trade", [_tick("US.MU", 1), _tick("US.MU", 2)])
    assert result["accepted"] == 2
    result = adapter._publish("trade", [_tick("US.MU", 3), _tick("US.NVDA", 4)])
    assert result["rejected_by_reason"] == {"rust_rejected": 2}
    assert [(m, c) for _, m, c, _ in reported] == [("US", "US.MU"), ("US", "US.NVDA")] and all(ts > 0 for *_, ts in reported)
    assert sink.stats()["dropped"] == 2 and sink.stats()["queue_depth"] == 2


def test_lane_evidence_of_an_earlier_connection_is_not_this_ones():
    control = SimpleNamespace(evidence=None)
    sink = FutuIngestShards(control=control)
    seen = []
    ShardedFutuCallbackAdapter(sink, generation=lambda: 2, observe=lambda *a: seen.append(a))
    sink.observe(1, "US.MU", "trade", 5)
    sink.observe(2, "US.MU", "trade", 3)
    assert seen == [("US.MU", "trade", 3)]


def test_the_plan_spreads_the_heaviest_codes_and_remembers_them(tmp_path):
    path, clock = tmp_path / "loads.json", SimpleNamespace(now=1_000_000.0)
    first = ShardPlan(3, path, now=lambda: clock.now)
    # In the order they first come: without history the two heaviest may share a shard.
    for code, rows in (("A", 900), ("B", 10), ("C", 10), ("D", 800), ("E", 700), ("F", 20)):
        first.shard_of(code, rows)
    first.save()
    clock.now += 86_400
    second = ShardPlan(3, path, now=lambda: clock.now)
    assert len({second.shard_of(code) for code in "ADE"}) == 3, "the three heaviest are apart"
    before = {code: second.shard_of(code) for code in "ABCDEF"}
    second.shard_of("B", 1_000_000)
    assert {code: second.shard_of(code) for code in "ABCDEF"} == before, "a code never moves while the process runs"
    path.write_text("not json", encoding="utf-8")
    assert ShardPlan(3, path).shard_of("A") == 0


def test_the_envelope_carries_the_events_data_without_copying_it():
    book = {"bids": [{"price": 1, "volume": 2.0}], "asks": []}
    event = RustLiveEvent(source="futu", market="US", code="US.MU", generation=1, sequence=3, event_type="orderbook",
                          exchange_ts_ns=5, arrival_ns=6, data=book)
    assert event.as_dict() == {
        "source": "futu", "market": "US", "code": "US.MU", "generation": 1, "sequence": 3, "event_type": "orderbook",
        "exchange_ts_ns": 5, "arrival_ns": 6, "data": book, "schema": "market-event-v2", "event_id": "futu:US:US.MU:1:orderbook:3",
        "time_quality": "exchange", "flags": {}}
    assert event.as_dict()["data"] is book
    assert BATCH_MAX <= 4096, "a larger batch is refused whole (COMMAND_BATCH_MAX)"


def test_the_daemon_ends_when_its_delivery_failed():
    from backend.futu.runtime import FutuRuntime
    from backend.futu.server import FutuDaemon

    runtime = FutuRuntime(service_factory=lambda: None)
    daemon = FutuDaemon(runtime)
    asked = threading.Event()
    daemon.server_exit_callback = asked.set
    runtime._ingest_failed("Futu ingest shard 1 ended: its output ended, exit code 1")
    assert asked.is_set()


def test_the_service_uses_the_shards_unless_it_is_given_a_sink(tmp_path):
    from service.market.futu.service import FutuMarketService

    service = FutuMarketService(tmp_path / "futu.db")
    assert isinstance(service.event_sink, FutuIngestShards) and isinstance(service.thin_callback, ShardedFutuCallbackAdapter)
    assert service.event_sink.shard_pids() == [], "no process before start()"
    given = FutuMarketService(tmp_path / "other.db", event_sink=SimpleNamespace(evidence=SimpleNamespace()))
    assert type(given.thin_callback) is FutuThinCallbackAdapter
