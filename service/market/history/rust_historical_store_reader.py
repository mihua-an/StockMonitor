"""Read-only reader for the Rust Historical Materializer's output store: where a partition is, and the one place Python
opens its events.

Isolation contract (docs/system-architecture/00_services_and_ports.md §2, the replay paragraph: 回放與盤中在結構上隔離): this
module and everything built on it may ONLY read files this store already
wrote. It never imports anything that could reach Market Runtime's
event.ingest, live WAL/checkpoint, or live subscription state -- there is no
such import here, by construction, not by discipline alone.

Layout matches health/materializer_job_runner.js's --out-dir and
analysis_runtime's materialize.rs partition scheme exactly (both read this
session, not guessed):
    <historical_root>/source=<source>/market=<MARKET>/trading_date=<DATE>/
        session=<SESSION>/<LOGICAL_CODE>/{manifest.json,events.jsonl.gz,state.json}

The events are gzipped JSON lines (native/market_runtime/src/partition_events.rs, the same rule in Rust): a partition
written before they were packed still has the plain ``events.jsonl``, read only while there is no packed file beside it.
"""
from __future__ import annotations

import gzip
import json
import re
import zlib
from pathlib import Path
from typing import Any, BinaryIO, Iterator

from service.platform import project_root as process_paths
import logging
from service.platform.failure_record import record_failure
from service.market.shared.session_identity_contract import iso_trading_date

_failure_log = logging.getLogger(__name__)


def default_historical_root() -> Path:
    # The active 設定 → 資料儲存 location (config/storage_settings.py); the data root's `historical` by default.
    from config.storage_settings import historical_root

    return historical_root(data_root=process_paths.DATA_ROOT)


_SEGMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,31}")


def partition_dir(
    *, source: str, market: str, logical_code: str, trading_date: str, session: str,
    historical_root: Path | None = None,
) -> Path:
    """Raises ValueError for an identity that is not a plain path segment: the parts come from a WebSocket query
    string, and `..` / separators / absolute paths would reach files outside the store."""
    parts = {"source": str(source).strip().lower(), "market": str(market).strip().upper(),
             "session": str(session).strip().upper(), "logical_code": str(logical_code).strip().upper()}
    bad = [name for name, value in parts.items() if not _SEGMENT.fullmatch(value) or ".." in value]
    try:
        date = iso_trading_date(trading_date)
    except ValueError:  # not an error: one bad part among others; the identity is refused below with all of them
        date = ""
        bad.append("trading_date")
    if bad:
        raise ValueError(f"invalid historical identity: {', '.join(bad)}")
    root = historical_root or default_historical_root()
    path = (
        root
        / f"source={parts['source']}"
        / f"market={parts['market']}"
        / f"trading_date={date}"
        / f"session={parts['session']}"
        / parts["logical_code"]
    )
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError("historical identity escapes the store root")
    return path


def read_manifest(
    *, source: str, market: str, logical_code: str, trading_date: str, session: str,
    historical_root: Path | None = None,
) -> dict[str, Any] | None:
    try:
        path = partition_dir(
            source=source, market=market, logical_code=logical_code, trading_date=trading_date,
            session=session, historical_root=historical_root,
        ) / "manifest.json"
    except ValueError:  # not an error: not a storable identity: nothing was ever materialized under it
        return None
    if not path.exists():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        record_failure(_failure_log, "reading a Rust historical manifest", exc)
        return None
    return payload if isinstance(payload, dict) else None


PACKED_EVENTS = "events.jsonl.gz"
PLAIN_EVENTS = "events.jsonl"


class PartitionDamaged(ValueError):
    """A committed partition whose events are not what its manifest says: never read around."""


def events_file(partition: Path) -> Path | None:
    """The events file of a partition folder: the packed one, else the plain one; None when it has neither."""
    for name in (PACKED_EVENTS, PLAIN_EVENTS):
        path = Path(partition) / name
        if path.is_file():
            return path
    return None


def open_events(partition: Path) -> BinaryIO:
    """The partition's events as a stream of JSON lines, whichever file holds them. Raises FileNotFoundError when it has
    none; reading a damaged packed file raises OSError, EOFError or zlib.error (its own checksum is checked at the end)."""
    path = events_file(partition)
    if path is None:
        raise FileNotFoundError(f"{partition} has no recorded events")
    return gzip.open(path, "rb") if path.name == PACKED_EVENTS else path.open("rb")


def iter_events(
    *, source: str, market: str, logical_code: str, trading_date: str, session: str,
    historical_root: Path | None = None,
) -> Iterator[dict[str, Any]]:
    """Yield each materialized MarketEvent in durable order.

    Yields nothing (not an error) when the partition doesn't exist or is not committed (no manifest) -- a
    session that was never materialized is a legitimate case for a caller to handle
    (e.g. "no data available for this identity") rather than an exception.

    Raises PartitionDamaged, recorded, when the events do not unpack, a line does not decode or their number is not
    the manifest's. (Their content hash is Rust B's to check: ``--verify-partitions``, historical_store.py.)
    """
    try:
        path = partition_dir(
            source=source, market=market, logical_code=logical_code, trading_date=trading_date,
            session=session, historical_root=historical_root,
        )
    except ValueError:  # not an error: not a storable identity: nothing was ever materialized under it
        return
    manifest = read_manifest(source=source, market=market, logical_code=logical_code, trading_date=trading_date,
                             session=session, historical_root=historical_root)
    if manifest is None:
        return
    count = 0
    try:
        with open_events(path) as handle:
            for line in handle:
                if not line.strip():
                    continue
                event = json.loads(line)
                count += 1
                yield event
        if count != manifest.get("event_count"):
            raise ValueError(f"{count} events, manifest event_count {manifest.get('event_count')}")
    except (OSError, EOFError, zlib.error, ValueError) as exc:
        record_failure(_failure_log, f"reading the events of {path}", exc)
        raise PartitionDamaged(f"{path} after {count} events: {exc}") from exc
