"""A partition's recorded events as columns: the prints, order books and quotes of one product, each at the time the
exchange gave it, as Rust B counts them; what came in one moment stays in the order it arrived.

The events come through the historical store's one reader (rust_historical_store_reader.open_events), so a packed
partition and a plain one read the same. Only events the exchange timed are used.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.json as pj

from service.market.history.rust_historical_store_reader import PartitionDamaged, open_events

BLOCK = 16 << 20
# The file is in arrival order; an event may arrive this long after its own exchange time, or before it by a clock that is off.
ARRIVAL_SLACK_NS = 120 * 10**9

_LEVELS = pa.list_(pa.struct([("price", pa.int64()), ("volume", pa.float64())]))
FLAGS = ("simtrade", "auction", "no_last_sale", "after_hours")
PRINTS = pa.struct([("kind", pa.string()), ("price", pa.int64()), ("volume", pa.float64()), ("side", pa.int64()),
                    *((name, pa.bool_()) for name in FLAGS), ("bids", _LEVELS), ("asks", _LEVELS)])
QUOTE_FIELDS = ("current", "open", "high", "low", "total_volume", "average", "total_amount")
COUNT_FIELDS = ("advance_count", "decline_count", "flat_count", "limit_up_count", "limit_down_count")
# `volume`: what a 台指期 quote traded itself, 0 on one that only repeats the price.
QUOTES = pa.struct([("kind", pa.string()), *((name, pa.float64()) for name in (*QUOTE_FIELDS, "volume", *COUNT_FIELDS))])


def _arrival(line: bytes) -> int:
    key = b'"arrival_ns":'
    at = line.index(key) + len(key)
    end = at
    while line[end:end + 1].isdigit():
        end += 1
    return int(line[at:end])


def read_columns(partition: Path, payload: pa.StructType, *, expected: int, low: int | None = None,
                 high: int | None = None) -> pa.Table | None:
    """The exchange-timed events of a partition, or None when it has none. With `low` and `high` (epoch ns) only the
    events of that stretch, decoding only the blocks that can hold them. `expected` is the manifest's event count: a
    partition holding another number of lines raises PartitionDamaged, never read as a whole one."""
    schema = pa.schema([("exchange_ts_ns", pa.int64()), ("time_quality", pa.string()), ("a_received_ns", pa.int64()), ("payload", payload)])
    options = pj.ParseOptions(explicit_schema=schema, unexpected_field_behavior="ignore")
    tables, lines = [], 0
    with open_events(partition) as file:
        while block := file.read(BLOCK):
            block += file.readline()
            lines += block.count(b"\n") + (not block.endswith(b"\n"))
            if low is not None and high is not None:
                last = block[block.rstrip(b"\n").rfind(b"\n") + 1:]
                if _arrival(last) < low - ARRIVAL_SLACK_NS or _arrival(block[:block.index(b"\n") + 1]) > high + ARRIVAL_SLACK_NS:
                    continue
            tables.append(pj.read_json(pa.BufferReader(block), read_options=pj.ReadOptions(block_size=len(block) + 1, use_threads=False), parse_options=options))
    if lines != expected:
        raise PartitionDamaged(f"{partition} holds {lines} events, its manifest says {expected}")
    if not tables:
        return None
    table = pa.concat_tables(tables)
    keep = pc.equal(table["time_quality"], "exchange")
    if low is not None and high is not None:
        keep = pc.and_(keep, pc.and_(pc.greater_equal(table["exchange_ts_ns"], low), pc.less(table["exchange_ts_ns"], high)))
    table = table.filter(keep).combine_chunks()
    # Some events arrive long after their moment (another product's, a 分時 row stamped at its minute's end): in arrival
    # order every one after such a row would be held back to it. numpy's stable sort, which pyarrow's is not.
    return table.take(pa.array(np.argsort(table["exchange_ts_ns"].to_numpy(), kind="stable"))) if table.num_rows else None


def payload_of(table: pa.Table) -> pa.StructArray:
    column = table["payload"]
    return column.chunk(0) if column.num_chunks else column.combine_chunks()


def field(struct: Any, name: str, fill: Any = 0) -> np.ndarray:
    return pc.fill_null(pc.struct_field(struct, name), fill).to_numpy(zero_copy_only=False)


def kinds(struct: Any) -> np.ndarray:
    return pc.struct_field(struct, "kind").to_numpy(zero_copy_only=False)


def book_levels(column: Any, depth: int) -> list[np.ndarray]:
    """`depth` price and volume columns of a list of levels; 0 where the book is shallower."""
    column = pc.fill_null(column, [])
    offsets, values = column.offsets.to_numpy(), column.values
    prices, volumes = field(values, "price"), field(values, "volume")
    start, end, out = offsets[:-1], offsets[1:], []
    for i in range(depth):
        if not len(prices):
            out += [np.zeros(len(start)), np.zeros(len(start))]
            continue
        at = np.minimum(start + i, len(prices) - 1)
        price = np.where(start + i < end, prices[at], 0)
        out += [price, np.where(price > 0, np.minimum(np.rint(volumes[at]), 2e9), 0)]
    return out
