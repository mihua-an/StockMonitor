"""The samples of a feature shard, as parquet: written once per date, read one date at a time.

Rust B writes a date's samples as JSON lines; ``write_shard`` keeps them as one parquet file with each horizon's price
path (``future_{h}_state`` / ``_max`` / ``_min``: the labels are applied when the shard is read, so a changed barrier
needs no new export). ``LabelCounts`` adds up what a dataset's manifest states about its shards; ``read_rows`` reads
the rows and columns a run trains on.

pyarrow is imported where it is used: realtime_api imports dataset.py at start for the training routes.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np

from service.analysis.online_training.labels import label_columns, labels

SAMPLES_FILE = "samples.parquet"
# What B writes in the shard's directory, read once and removed.
EXPORTED_FILE = "samples.jsonl"
KEY_COLUMNS = ("source", "market", "trading_date", "session", "code")
INT_COLUMNS = ("durable_sequence", "cutoff_ns", "generation")


def _future_columns(minutes: int) -> tuple[str, str, str]:
    return f"future_{int(minutes)}_state", f"future_{int(minutes)}_max", f"future_{int(minutes)}_min"


def write_shard(directory: Path, manifest: dict[str, Any]) -> int:
    """``samples.jsonl`` of `directory` as its ``samples.parquet``, the JSON lines removed; the number of samples."""
    import pyarrow as pa
    import pyarrow.json as pj
    import pyarrow.parquet as pq

    numeric, categorical = list(manifest["numeric_columns"]), list(manifest.get("category_columns") or [])
    horizons = [int(m) for m in manifest["horizons_minutes"]]
    exported = Path(directory) / EXPORTED_FILE
    path_type = pa.struct([("state", pa.string()), ("max", pa.float64()), ("min", pa.float64())])
    schema = pa.schema([*((name, pa.string()) for name in KEY_COLUMNS), *((name, pa.int64()) for name in INT_COLUMNS),
                        ("values", pa.list_(pa.float64())), ("categories", pa.list_(pa.string())),
                        ("future", pa.struct([(str(m), path_type) for m in horizons]))])
    if exported.stat().st_size:
        read = pj.read_json(exported, parse_options=pj.ParseOptions(explicit_schema=schema, unexpected_field_behavior="ignore"),
                            read_options=pj.ReadOptions(use_threads=False, block_size=8 << 20)).combine_chunks()
    else:
        read = schema.empty_table()
    rows = read.num_rows

    def flat(name: str, width: int) -> Any:
        """A list column of `width` values per row as its flat values; a row of any other width is refused."""
        lists = read[name].combine_chunks()
        lengths = lists.value_lengths().fill_null(0).to_numpy(zero_copy_only=False) if rows else np.zeros(0)
        if (lengths != width).any():
            raise ValueError(f"{exported}: a sample does not have {width} {name}")
        return lists.flatten()

    values = flat("values", len(numeric)).to_numpy(zero_copy_only=False).reshape(rows, len(numeric))
    categories = flat("categories", len(categorical))
    columns: dict[str, Any] = {name: read[name] for name in (*KEY_COLUMNS, *INT_COLUMNS)}
    columns.update({name: categories.take(pa.array(np.arange(i, rows * len(categorical), len(categorical))))
                    for i, name in enumerate(categorical)})
    columns.update({name: values[:, i] for i, name in enumerate(numeric)})
    paths = read["future"].combine_chunks()
    for minutes in horizons:
        path = paths.field(str(minutes))
        columns.update(zip(_future_columns(minutes), (path.field("state"), path.field("max"), path.field("min"))))
    pq.write_table(pa.table(columns), Path(directory) / SAMPLES_FILE)
    exported.unlink()
    return rows


class LabelCounts:
    """What a dataset's manifest states about its samples, added up shard by shard: rows, distinct codes, each label
    column's available / positive, each horizon's label states."""

    def __init__(self, horizons: Iterable[int]) -> None:
        self.horizons = [int(m) for m in horizons]
        self.rows = 0
        self.codes: set[str] = set()
        self.label_states: dict[str, dict[str, int]] = {f"{m}m": {} for m in self.horizons}
        self._labels = {col: [0, 0] for m in self.horizons for col in label_columns(m)}     # available, positive

    def add(self, shard_file: Path) -> None:
        import pyarrow.compute as pc
        import pyarrow.parquet as pq

        shard = pq.read_table(shard_file, columns=["code", *(name for m in self.horizons for name in _future_columns(m))])
        for minutes in self.horizons:
            up, down, states = _labels_of(shard, minutes)
            for name, count in zip(*np.unique(states, return_counts=True)):
                counted = self.label_states[f"{minutes}m"]
                counted[str(name)] = counted.get(str(name), 0) + int(count)
            for col, value in zip(label_columns(minutes), (up, down)):
                self._labels[col][0] += int(np.count_nonzero(~np.isnan(value)))
                self._labels[col][1] += int(np.count_nonzero(value == 1))
        self.rows += shard.num_rows
        self.codes.update(pc.unique(shard["code"]).to_pylist())

    def label_stats(self) -> dict[str, dict[str, Any]]:
        return {col: {"samples": self.rows, "available": available, "positive": positive,
                      "positive_ratio": positive / available if available else None}
                for col, (available, positive) in self._labels.items()}


def _labels_of(shard: Any, minutes: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    return labels(*(shard[name].to_numpy() for name in _future_columns(minutes)))


def read_rows(shard_file: Path, numeric: list[str], categorical: list[str], horizons: Iterable[int],
              keep: Callable[[Any], np.ndarray] | None = None) -> tuple[Any, np.ndarray]:
    """One shard's samples as (key, category and label columns; the numeric columns as float32, the type every model
    reads). `keep` gets the key columns as a frame and answers which rows to read (None: all)."""
    import pyarrow.parquet as pq

    source = pq.ParquetFile(shard_file)
    frame = source.read(columns=[*KEY_COLUMNS, *INT_COLUMNS, *categorical]).to_pandas()
    future = source.read(columns=[name for m in horizons for name in _future_columns(m)])
    for minutes in horizons:
        up, down, _states = _labels_of(future, minutes)
        for col, value in zip(label_columns(minutes), (up, down)):
            frame[col] = value.astype(np.float32)
    kept = None if keep is None else np.flatnonzero(keep(frame))
    if kept is not None:
        frame = frame.iloc[kept].reset_index(drop=True)
    values = np.empty((len(frame), len(numeric)), dtype=np.float32)
    # One column in float64 at a time: a whole date's would be as large as everything else a run holds of it.
    table = source.read(columns=list(numeric))
    for i, name in enumerate(numeric):
        column = table[name].to_numpy()
        values[:, i] = column if kept is None else column[kept]
    return frame, values
