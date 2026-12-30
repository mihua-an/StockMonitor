"""How the live models did on the days after they went live, and which registered models are kept."""
from __future__ import annotations

import json

import numpy as np
import pandas as pd

from service.analysis.online_training import models, trainer
from service.analysis.online_training.registry import OnlineModelRegistry

SPEC = {"schema_digest": "spec-1"}


def registry_with(tmp_path, *, decided="2026-12-22T15:30:00+08:00", promoted=True, spec=SPEC):
    registry = OnlineModelRegistry(tmp_path / "reg")
    directory = registry.model_dir("m-live")
    directory.mkdir(parents=True)
    (directory / "model.onnx").write_bytes(b"onnx")
    matrix = models.FeatureMatrix(["a", "b"], [], "code")
    (directory / "manifest.json").write_text(json.dumps({
        "model_id": "m-live", "model_version": "run-20261222T073000Z-aaaaaa", "artifact": {"path": "model.onnx"}, "feature_spec": spec,
        "io": matrix.io(), "label_column": "up_3m", "validation": {"by_date": {"2026-12-22": {}}}}), encoding="utf-8")
    registry.champions_path.write_text(json.dumps({"3m_up": {"model_id": "m-live", "promotion": {
        "promoted": promoted, "decided_at": decided, "reason": None if promoted else "BELOW_VOLATILITY"}}}), encoding="utf-8")
    return registry


def rows(date, labels):
    n = len(labels)
    return pd.DataFrame({"trading_date": [date] * n, "a": np.linspace(0, 1, n, dtype=np.float32), "b": np.zeros(n, np.float32), "up_3m": labels})


def test_a_live_model_is_scored_only_on_days_it_was_live_for_and_never_saw(tmp_path, monkeypatch):
    monkeypatch.setattr(models, "predict_onnx", lambda artifact, x: x[:, 0].astype(float))   # called from 0.5 on
    parts = [rows("2026-12-22", [1, 1]), rows("2026-12-23", [0, 0, 1, None, 1]), rows("2026-12-24", [1, 0])]
    dataset = {"feature_spec": SPEC}
    registry = registry_with(tmp_path)
    scored = trainer.score_live(registry, parts, dataset)
    assert scored == {"2026-12-23": {"3m_up": {"model_id": "m-live", "samples": 4, "positives": 2, "called": 2, "hits": 2}},
                      "2026-12-24": {"3m_up": {"model_id": "m-live", "samples": 2, "positives": 1, "called": 1, "hits": 0}}}
    registry.note_live(scored)
    registry.note_live({"2026-12-24": {"3m_up": {"model_id": "later"}, "3m_down": {"model_id": "d"}}})
    record = registry.live_record()
    assert record["2026-12-24"]["3m_up"]["model_id"] == "m-live" and record["2026-12-24"]["3m_down"]["model_id"] == "d"

    # Live only from the afternoon of the 23rd: that day's session was another model's.
    late = registry_with(tmp_path / "late", decided="2026-12-23T07:30:00+00:00")
    assert list(trainer.score_live(late, parts, dataset)) == ["2026-12-24"]
    # Kept by a later run whose winner did not go live: it is live since its own run.
    kept = registry_with(tmp_path / "kept", decided="2026-12-23T15:30:00+08:00", promoted=False)
    assert list(trainer.score_live(kept, parts, dataset)) == ["2026-12-23", "2026-12-24"]
    assert trainer.score_live(registry_with(tmp_path / "spec", spec={"schema_digest": "old"}), parts, dataset) == {}


def test_only_live_models_and_those_a_kept_report_names_stay(tmp_path):
    registry = registry_with(tmp_path)
    for name in ("m-reported", "m-old", "m-older"):
        registry.model_dir(name).mkdir()
    assert registry.prune_models([{"slots": {"3m_up": {"model_id": "m-reported"}, "5m_up": {"status": "INSUFFICIENT_LABELS"}}}]) == ["m-old", "m-older"]
    assert sorted(p.name for p in (registry.root / "models").iterdir()) == ["m-live", "m-reported"]
    registry.champions_path.write_text("{broken", encoding="utf-8")
    assert registry.prune_models([]) == [], "which models are live is not known: none is removed"
    assert registry.model_dir("m-live").is_dir()
