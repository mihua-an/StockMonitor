"""A partition's events are read from its packed file, and a damaged one is an error, never read around."""
from __future__ import annotations

import pytest

from service.market.history.historical_store import HistoricalStore
from service.market.history.rust_historical_store_reader import PartitionDamaged, iter_events, partition_dir
from tests.historical_fixtures import encode, event, needs_verifier, write_events, write_partition

IDENTITY = {"source": "shioaji", "market": "STK", "logical_code": "2330", "trading_date": "2026-09-23", "session": "DAY"}


def test_packed_and_plain_events_are_read_alike_and_the_packed_file_is_the_one_read(tmp_path):
    path = partition_dir(**IDENTITY, historical_root=tmp_path)
    read = lambda: [e["durable_sequence"] for e in iter_events(**IDENTITY, historical_root=tmp_path)]
    assert read() == [], "nothing was materialized"
    raw = write_partition(path, [event(n) for n in (1, 2, 3)])
    assert read() == [1, 2, 3]
    (path / "events.jsonl").write_bytes(encode([event(9)]))
    assert read() == [1, 2, 3], "a plain file beside the packed one is not read"
    (path / "events.jsonl").write_bytes(raw)
    (path / "events.jsonl.gz").unlink()
    assert read() == [1, 2, 3], "a partition written before events were packed"
    (path / "manifest.json").unlink()
    assert read() == [], "not committed"


def test_damaged_events_are_an_error_not_a_shorter_day(tmp_path):
    path = partition_dir(**IDENTITY, historical_root=tmp_path)
    good = [event(n) for n in range(1, 200)]
    raw = write_partition(path, good)
    packed = (path / "events.jsonl.gz").read_bytes()
    bent = bytearray(packed)
    bent[len(bent) // 2] ^= 0xFF
    for name, content in {"cut short": packed[:-20], "a byte changed": bytes(bent)}.items():
        (path / "events.jsonl.gz").write_bytes(content)
        with pytest.raises(PartitionDamaged):
            print(name, len(list(iter_events(**IDENTITY, historical_root=tmp_path))))
    for lines in ([good[0], "{broken", *good[2:]], good[:-1]):
        write_events(path, encode(lines))
        with pytest.raises(PartitionDamaged):
            list(iter_events(**IDENTITY, historical_root=tmp_path))
    (path / "events.jsonl").write_bytes(raw)
    with pytest.raises(PartitionDamaged):
        list(iter_events(**IDENTITY, historical_root=tmp_path))


@needs_verifier
def test_packing_a_partition_leaves_its_coverage_and_fingerprint_as_they_were(tmp_path):
    """The same content: a cache built from the plain file is not stale, and nothing is recomputed for it."""
    path = partition_dir(**IDENTITY, historical_root=tmp_path)
    raw = write_partition(path, [event(n) for n in (1, 2, 3)], completeness="complete", loss_evidence=[])
    (path / "events.jsonl.gz").unlink()
    (path / "events.jsonl").write_bytes(raw)
    store = HistoricalStore(tmp_path)
    plain = store.completeness("2330", "2026-09-23", market="STK")
    write_events(path, raw)
    assert plain["completeness"] == "complete" and store.completeness("2330", "2026-09-23", market="STK") == plain
    (path / "events.jsonl").unlink()
    assert store.completeness("2330", "2026-09-23", market="STK") == plain


@needs_verifier
def test_a_damaged_events_file_is_a_gap_whatever_its_manifest_says(tmp_path):
    """Coverage trusted the manifest alone, so a partition with a damaged line still read as complete."""
    path = partition_dir(source="shioaji", market="STK", logical_code="2330", trading_date="2026-09-23", session="DAY",
                         historical_root=tmp_path)
    good = [event(n) for n in (1, 2, 3)]
    write_partition(path, good, completeness="complete", loss_evidence=[])
    store = HistoricalStore(tmp_path)
    assert store.completeness("2330", "2026-09-23", market="STK")["completeness"] == "complete"
    write_events(path, encode([good[0], "{broken", good[2]]))
    result = store.completeness("2330", "2026-09-23", market="STK")
    assert result["completeness"] == "gap_detected"
    assert any("undecodable" in item for item in result["loss_evidence"]), result
    # A file whose lines decode but differ from what the manifest committed is CORRUPT (A's check_committed,
    # which B's verify.rs applies), named with what differs.
    write_events(path, encode(good[:2]))
    result = store.completeness("2330", "2026-09-23", market="STK")
    assert result["completeness"] == "gap_detected" and any("CORRUPT: 2 lines, manifest event_count Some(3)" in item for item in result["loss_evidence"]), result


@needs_verifier
def test_a_valid_event_changed_into_another_is_a_gap(tmp_path):
    """Only the line count and JSON decoding were checked, so an event rewritten into another
    valid one (same count) still read as complete. The bytes must hash to the manifest's content hash, and every line
    must be a market event."""
    path = partition_dir(source="shioaji", market="STK", logical_code="2330", trading_date="2026-09-23", session="DAY",
                         historical_root=tmp_path)
    good = [event(n) for n in (1, 2, 3)]
    write_partition(path, good, completeness="complete", loss_evidence=[])
    store = HistoricalStore(tmp_path)
    before = store.completeness("2330", "2026-09-23", market="STK")
    assert before["completeness"] == "complete", before
    write_events(path, encode([good[0], event(2, exchange_ts_ns=99), good[2]]))
    after = store.completeness("2330", "2026-09-23", market="STK")
    assert after["completeness"] == "gap_detected" and any("CORRUPT: content hash" in item for item in after["loss_evidence"]), after
    # No manifest changed, yet the fingerprint did, so a replay cache built before the damage is stale.
    assert after["fingerprint"] != before["fingerprint"]
    write_partition(path, [good[0], {"durable_sequence": 2}, good[2]], completeness="complete", loss_evidence=[])
    foreign = store.completeness("2330", "2026-09-23", market="STK")
    assert foreign["completeness"] == "gap_detected" and any("undecodable" in item for item in foreign["loss_evidence"]), \
        "JSON that is not a market event is damage even under a matching hash"


@needs_verifier
def test_the_check_cache_keeps_one_entry_per_file(tmp_path):
    """Every rewrite of a partition left its old (path, size, mtime) entry behind forever."""
    path = partition_dir(source="shioaji", market="STK", logical_code="2330", trading_date="2026-09-23", session="DAY",
                         historical_root=tmp_path)
    store = HistoricalStore(tmp_path)
    for count in (1, 2, 3):
        write_partition(path, [event(n) for n in range(1, count + 1)], completeness="complete", loss_evidence=[])
        assert store.completeness("2330", "2026-09-23", market="STK")["completeness"] == "complete"
    assert list(store._artifact_checks) == [str(path)]
    (path / "events.jsonl.gz").unlink()
    assert store.completeness("2330", "2026-09-23", market="STK")["completeness"] == "gap_detected"
    assert store._artifact_checks == {}, "a file that is gone leaves no entry"


def test_a_partition_that_cannot_be_verified_is_never_complete(tmp_path):
    """The verifier missing is reported (recorded), never read as an intact partition."""
    path = partition_dir(source="shioaji", market="STK", logical_code="2330", trading_date="2026-09-23", session="DAY",
                         historical_root=tmp_path)
    write_partition(path, [event(1)], completeness="complete", loss_evidence=[])
    store = HistoricalStore(tmp_path, verifier=tmp_path / "missing.exe")
    result = store.completeness("2330", "2026-09-23", market="STK")
    assert result["completeness"] == "gap_detected" and any("could not be verified" in item for item in result["loss_evidence"]), result
