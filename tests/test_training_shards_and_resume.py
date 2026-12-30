"""The nightly training ends within its time: a date's shard is parquet and survives a new listing, a stopped run goes on
from its finished slots, and a run that fails still drops the surplus datasets."""
from __future__ import annotations

import json
import math
import os
import shutil

import numpy as np
import pandas as pd
import pytest

from service.analysis.online_training import finished_slots, models
from service.analysis.online_training import samples as samples_module
from service.analysis.online_training import trainer as trainer_module
from service.analysis.online_training.dataset import (FeatureContext, OnlineDatasetBuilder, RustFeatureExporter,
                                                      available_dates, load_dataset, partition_fingerprint, read_manifest)
from service.analysis.online_training.labels import LABEL_POLICY
from service.analysis.online_training.registry import OnlineModelRegistry
from service.analysis.online_training.trainer import OnlineModelTrainer
from service.platform import project_root as process_paths
from tests.online_training_fixtures import CODES, DATES
from tests.support.online_training_store import store  # noqa: F401  -- the module-scoped dataset fixture


class _Wrapped:
    """The real exporter, with a copy of the JSON lines B wrote and the dates it exported."""

    def __init__(self, exporter, keep) -> None:
        self.exporter, self.keep, self.binary, self.calls = exporter, keep, exporter.binary, []

    def spec(self):
        return self.exporter.spec()

    def context_fingerprint(self, date, codes):
        return self.exporter.context_fingerprint(date, codes)

    def export(self, **kwargs):
        manifest = self.exporter.export(**kwargs)
        self.calls.append(kwargs["date"])
        shutil.copyfile(kwargs["out"] / samples_module.EXPORTED_FILE, self.keep / f"{kwargs['date']}.jsonl")
        return manifest


def _expected(path, numeric, categorical, horizons):
    """The dataset rows of B's JSON lines, read one by one."""
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        sample = json.loads(line)
        row = {**{k: sample[k] for k in ("source", "market", "trading_date", "session", "code", "durable_sequence", "cutoff_ns", "generation")},
               **{name: math.nan if value is None else float(np.float32(value)) for name, value in zip(numeric, sample["values"], strict=True)},
               **dict(zip(categorical, sample["categories"], strict=True))}
        for h in horizons:
            path_ = sample["future"][str(h)]
            known = path_["state"] == "OK"
            row[f"label_up_{h}m"] = float(path_["max"] >= LABEL_POLICY["barrier_up"]) if known else math.nan
            row[f"label_down_{h}m"] = float(path_["min"] <= LABEL_POLICY["barrier_down"]) if known else math.nan
        rows.append(row)
    return pd.DataFrame(rows)


def test_the_parquet_shards_give_the_rows_of_b_s_json_lines(store, tmp_path):
    root, _directory, manifest, exporter = store
    wrapped = _Wrapped(exporter, tmp_path)
    built = OnlineDatasetBuilder(root / "hist", tmp_path / "out", wrapped).build(DATES)
    assert built["dataset_id"] == manifest["dataset_id"]
    frame, _ = load_dataset(tmp_path / "out" / built["dataset_id"])
    expected = pd.concat([_expected(tmp_path / f"{date}.jsonl", built["numeric_columns"], built["category_columns"], built["horizons_minutes"])
                          for date in DATES], ignore_index=True)
    pd.testing.assert_frame_equal(frame[expected.columns], expected, check_dtype=False, check_exact=True)
    for h in built["horizons_minutes"]:
        assert built["label_stats"][f"label_up_{h}m"]["positive"] == int(expected[f"label_up_{h}m"].sum())
        assert sum(built["label_states"][f"{h}m"].values()) == len(expected) == built["samples"]
    for shard in (tmp_path / "out" / "shards").glob("*/*"):
        assert sorted(p.name for p in shard.iterdir()) == ["manifest.json", "samples.parquet"]
    # The same shards again: the dataset is found without reading them.
    for file in (tmp_path / "out" / "shards").glob("*/*/samples.parquet"):
        file.write_bytes(b"not read")
    assert OnlineDatasetBuilder(root / "hist", tmp_path / "out", wrapped).build(DATES) == built
    assert sorted(wrapped.calls) == list(DATES)


def test_a_shard_of_json_lines_is_no_training_data(store, tmp_path):
    root, _directory, _manifest, exporter = store
    OnlineDatasetBuilder(root / "hist", tmp_path, exporter).build(DATES[:1], horizons_minutes=[3])
    spec = exporter.spec()["schema_digest"]
    empty = tmp_path / "no raw history"
    assert available_dates(empty, tmp_path / "shards", spec_digest=spec, horizons=[3]) == [DATES[0]]
    path = next((tmp_path / "shards").glob("*/*/manifest.json"))
    path.write_text(json.dumps({**json.loads(path.read_text(encoding="utf-8")), "schema": "feature-dataset-v1"}), encoding="utf-8")
    assert available_dates(empty, tmp_path / "shards", spec_digest=spec, horizons=[3]) == []


def test_a_new_listing_leaves_every_past_date_s_shard_as_it_is(store, tmp_path):
    root, _directory, _manifest, exporter = store
    master = tmp_path / "security_master.csv"
    indexes = process_paths.PROJECT_ROOT / "config" / "tw_industry_indexes.json"
    listed = [f"{code},TSE,24" for code in CODES]

    def shard_ids(lines):
        master.write_text("\n".join(["code,market,industry_code", *lines]) + "\n", encoding="utf-8")
        bound = RustFeatureExporter(exporter.binary, FeatureContext(industry_indexes=indexes, security_master=master))
        builder, spec = OnlineDatasetBuilder(root / "hist", tmp_path, bound), bound.spec()
        return [builder.shard_id(date, (3,), spec, partition_fingerprint(root / "hist", date)) for date in DATES]

    before = shard_ids(listed)
    assert shard_ids([*listed, "7799,OTC,31"]) == before
    assert shard_ids([f"{CODES[0]},TSE,31", *listed[1:]]) != before, "a stock of the date changed its industry"


def test_the_large_order_rules_are_part_of_a_shard(store, tmp_path):
    from config.config_revisions import ConfigRevisionStore

    root, _directory, _manifest, exporter = store
    entries, rules = partition_fingerprint(root / "hist", DATES[0]), ConfigRevisionStore(tmp_path / "config", "flow_rules")

    def shard_id(lots, code=None):
        rule = {"rule_id": "tw", "match": {"source": "shioaji", "market": "STK", "code": code}, "threshold_type": "volume",
                "threshold": lots, "unit": "lot", "unit_size": 1000, "currency": "TWD"}
        saved = rules.save({"rules": [rule], "side_inference": "quote_rule"}, expected_revision=rules.pointer().get("latest"), source="test")
        rules.set_active(saved["revision"], verified=True)
        bound = RustFeatureExporter(exporter.binary, FeatureContext(config_root=tmp_path / "config"))
        return OnlineDatasetBuilder(root / "hist", tmp_path, bound).shard_id(DATES[0], (3,), exporter.spec(), entries)

    first = shard_id(50)
    assert shard_id(50) == first, "a new revision of the same rule"
    assert shard_id(60) != first


def test_prune_never_drops_the_dataset_in_use(store, tmp_path):
    root, _directory, _manifest, exporter = store
    builder = OnlineDatasetBuilder(root / "hist", tmp_path, exporter)
    used = builder.build(DATES[:1], horizons_minutes=[3])
    for date in DATES[1:]:
        builder.build([date], horizons_minutes=[3])
    os.utime(tmp_path / used["dataset_id"], (1, 1))
    builder.prune(used=used, retention_days=None, keep_datasets=2)
    left = sorted(p.name for p in tmp_path.glob("ods-*"))
    assert used["dataset_id"] in left and len(left) == 2


class _Stopped(BaseException):
    """The process ended here."""


@pytest.fixture
def fits(monkeypatch):
    """How many candidates are fitted; `stop_at` ends the run at that many fits."""
    calls = {"count": 0, "stop_at": None}
    real = models.fit

    def fit(kind, *args, **kwargs):
        if calls["count"] == calls["stop_at"]:
            raise _Stopped
        calls["count"] += 1
        return real(kind, *args, **kwargs)

    monkeypatch.setattr(models, "fit", fit)
    return calls


def _runs(store, tmp_path, fits):
    """One run stopped in its third slot of four, and what the next one does."""
    _root, directory, _manifest, _exporter = store
    registry, record = OnlineModelRegistry(tmp_path / "reg"), tmp_path / "finished_slots.json"

    def train(**kwargs):
        fits["count"] = 0
        return OnlineModelTrainer(registry).train(directory, horizons_minutes=[3, 5], finished_path=record, **kwargs)

    fits["stop_at"] = 7
    with pytest.raises(_Stopped):
        train()
    fits["stop_at"] = None
    assert list(json.loads(record.read_text(encoding="utf-8"))["slots"]) == ["3m_up", "3m_down"]
    return registry, record, train


def test_a_stopped_run_goes_on_from_its_finished_slots(store, tmp_path, fits):
    registry, record, train = _runs(store, tmp_path, fits)
    kept = json.loads(record.read_text(encoding="utf-8"))["slots"]
    steps = []
    report = train(progress=lambda _i, _n, step, detail=None: steps.append((step, detail)))
    assert fits["count"] == 6, "two candidates and the volatility baseline of the two slots left"
    assert [slot for slot, r in report["slots"].items() if r.get("reused")] == ["3m_up", "3m_down"]
    assert ("train 3m_up", {"reused": True}) in steps
    for slot, result in kept.items():
        assert report["slots"][slot]["model_id"] == result["model_id"] and report["slots"][slot]["metrics"] == result["metrics"]
    assert set(registry.champions()) == set(report["slots"]), "every slot of the run is decided, the taken over ones too"
    assert not record.exists(), "the run went live: the next one trains every slot"
    train()
    assert fits["count"] == 12


@pytest.mark.parametrize("difference", ["code", "library", "split", "recipe", "dataset", "damaged"])
def test_nothing_is_taken_over_when_anything_the_result_comes_from_differs(store, tmp_path, fits, monkeypatch, difference):
    _registry, record, train = _runs(store, tmp_path, fits)
    options = {}
    if difference == "code":
        monkeypatch.setattr(trainer_module, "code_digest", lambda: "another")
    elif difference == "library":
        versions = OnlineModelTrainer._versions()
        monkeypatch.setattr(OnlineModelTrainer, "_versions", staticmethod(lambda: {**versions, "sklearn": "0"}))
    elif difference == "split":
        options["test_only_dates"] = DATES[-1:]
        monkeypatch.setattr(trainer_module, "_split", lambda frame, only, real=trainer_module._split: (
            *real(frame, ())[:3], {**real(frame, ())[3], "test": list(only)[:0]}))
    elif difference == "recipe":
        options["recipe"] = trainer_module.RECIPE
    elif difference == "dataset":
        real = trainer_module.load_dataset
        monkeypatch.setattr(trainer_module, "load_dataset",
                            lambda d, **kwargs: (lambda frame, manifest: (frame, {**manifest, "dataset_id": "ods-other"}))(*real(d, **kwargs)))
    else:
        record.write_text(record.read_text(encoding="utf-8")[:-20], encoding="utf-8")
    report = train(promote=False, **options)
    assert fits["count"] == 12 and not any(r.get("reused") for r in report["slots"].values())


def test_a_finished_slot_whose_model_changed_or_whose_candidate_failed_is_trained_again(store, tmp_path, fits):
    registry, record, train = _runs(store, tmp_path, fits)
    body = json.loads(record.read_text(encoding="utf-8"))
    artifact = registry.model_dir(body["slots"]["3m_up"]["model_id"]) / "model.onnx"
    artifact.write_bytes(artifact.read_bytes() + b"x")
    body["slots"]["3m_down"]["rejected_candidates"] = [{"kind": "lightgbm", "reason": "FIT_FAILED"}]
    record.write_text(json.dumps(body), encoding="utf-8")
    assert not any(r.get("reused") for r in train(promote=False)["slots"].values())
    assert fits["count"] == 12


def test_the_code_digest_changes_with_any_training_module(tmp_path, monkeypatch):
    root = tmp_path / "online_training"
    shutil.copytree(finished_slots.CODE_ROOT, root, ignore=shutil.ignore_patterns("__pycache__"))
    (tmp_path / "inference").mkdir()
    shutil.copyfile(finished_slots.CODE_ROOT.parent / "inference" / "contract.py", tmp_path / "inference" / "contract.py")
    before = finished_slots.code_digest()
    monkeypatch.setattr(finished_slots, "CODE_ROOT", root)
    assert finished_slots.code_digest() == before
    (root / "models.py").write_bytes((root / "models.py").read_bytes() + b"\n")
    assert finished_slots.code_digest() != before


def test_a_run_that_fails_while_training_has_dropped_the_surplus_datasets(store, tmp_path, monkeypatch):
    from service.analysis.online_training import job as job_module

    root, _directory, _manifest, exporter = store
    out = tmp_path / "online_datasets"
    monkeypatch.setattr(job_module, "datasets_root", lambda: out)
    monkeypatch.setattr(job_module, "shard_root", lambda: out / "shards")
    monkeypatch.setattr(job_module, "training_root", lambda: tmp_path / "online_training")
    monkeypatch.setattr(job_module, "daily_summary_root", lambda: tmp_path / "summary")
    monkeypatch.setattr(job_module, "training_window", lambda dates, _days, _root: (dates[-1:], []))
    old = OnlineDatasetBuilder(root / "hist", out, exporter)
    for i, dates in enumerate((DATES[:1], DATES[1:2], DATES[:2], DATES[1:])):
        os.utime(out / old.build(dates)["dataset_id"], (i + 1, i + 1))

    def fails(self, directory, **kwargs):
        assert read_manifest(directory)["trading_dates"] == [DATES[-1]]
        raise RuntimeError("stopped while training")

    monkeypatch.setattr(OnlineModelTrainer, "train", fails)
    job = job_module.Job(mode="manual", job_id="t", exporter=exporter, hist_root=root / "hist")
    with pytest.raises(RuntimeError, match="stopped while training"):
        job.run()
    assert len(list(out.glob("ods-*"))) == 3 and len(job.status["pruned"]["datasets"]) == 2
    assert np.all([(p / "manifest.json").is_file() for p in out.glob("ods-*")])
