"""A run over a year of dates: only the recipe's rows and columns are read, a part's rows are bounded, and no date is left
out for it."""
from __future__ import annotations

import numpy as np
import pytest

from service.analysis.online_training import dataset as dataset_module
from service.analysis.online_training import trainer as trainer_module
from service.analysis.online_training.dataset import load_dataset
from service.analysis.online_training.labels import MINUTE_NS
from service.analysis.online_training.registry import OnlineModelRegistry
from service.analysis.online_training.trainer import ONLINE_V2_RECIPE, OnlineModelTrainer, _RowsToRead
from tests.online_training_fixtures import DATES
from tests.support.online_training_store import store  # noqa: F401  -- the module-scoped dataset fixture


def _read(directory, manifest):
    rows = _RowsToRead(directory, manifest, ONLINE_V2_RECIPE, ())
    return rows, load_dataset(directory, numeric=manifest["numeric_columns"][:5], categorical=[], keep=rows)[0]


def test_only_the_recipe_s_rows_and_columns_are_read_as_float32(store):
    _root, directory, manifest, _exporter = store
    everything, _ = load_dataset(directory)
    rows, frame = _read(directory, manifest)
    expected = ONLINE_V2_RECIPE.samples(everything).reset_index(drop=True)
    assert rows.every_minutes == {} and len(frame) == len(expected) < len(everything)
    for name in ("code", "trading_date", "cutoff_ns", "label_up_3m", *manifest["numeric_columns"][:5]):
        np.testing.assert_array_equal(frame[name].to_numpy(), expected[name].to_numpy(), err_msg=name)
    assert set(frame[manifest["numeric_columns"][:5]].dtypes) == {np.dtype("float32")}
    assert manifest["numeric_columns"][5] not in frame


def test_a_part_with_too_many_rows_gives_one_minute_in_k_of_every_date(store, monkeypatch):
    _root, directory, manifest, _exporter = store
    _rows, whole = _read(directory, manifest)
    # Three dates to train on, a fourth part's worth of rows allowed: with every date thinned, none dropped.
    monkeypatch.setattr(trainer_module, "split_by_date", lambda dates, _only: {"train": list(dates), "test": []})
    monkeypatch.setattr(trainer_module, "MAX_PART_ROWS", len(whole) // 3)
    rows, frame = _read(directory, manifest)
    step = rows.every_minutes["train"]
    assert step in (3, 4) and rows.every_minutes == {"train": step}
    assert list(frame["trading_date"].unique()) == list(DATES)
    phases = [set((part["cutoff_ns"] // MINUTE_NS) % step) for _date, part in frame.groupby("trading_date")]
    assert all(len(phase) == 1 for phase in phases) and len(set.union(*phases)) == 3, "the kept minutes move from date to date"
    assert frame.groupby("trading_date").size().min() > len(whole) / len(DATES) / step * 0.7


def test_the_report_and_the_identity_say_how_the_rows_were_thinned(store, tmp_path, monkeypatch):
    _root, directory, _manifest, _exporter = store
    monkeypatch.setattr(trainer_module, "MAX_PART_ROWS", 100)
    report = OnlineModelTrainer(OnlineModelRegistry(tmp_path / "reg")).train(directory, horizons_minutes=[3], directions=["up"], promote=False)
    slot = report["slots"]["3m_up"]
    assert report["split"]["every_minutes"]["train"] > 1 and slot["counts"]["train"] <= 100 * 1.1
    assert slot["counts"]["validation"] > 100, "the validation day is always whole"


def test_the_dates_are_read_one_at_a_time(store, monkeypatch):
    _root, directory, manifest, _exporter = store
    read, real = [], dataset_module.read_rows
    monkeypatch.setattr(dataset_module, "read_rows", lambda path, *args: read.append(path.parent.parent.name) or real(path, *args))
    seen = []
    load_dataset(directory, numeric=[], categorical=[], progress=lambda i, n: seen.append((i, n, len(read))))
    assert seen == [(i, len(DATES), i) for i in range(1, len(DATES) + 1)], "progress after every date: Health's heartbeat"
    assert read == list(manifest["trading_dates"])


def test_warm_starting_the_next_c_finds_the_same_held_out_losses():
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import log_loss

    from service.analysis.online_training import models

    rng = np.random.default_rng(3)
    z = rng.normal(size=(3000, 12))
    y = (z[:, 0] * 0.8 + rng.normal(size=3000) > 0.5).astype(int)
    folds = models.logistic_folds(np.repeat([f"d{i}" for i in range(6)], 500), np.arange(3000))
    best, losses = models._choose_c(z, y, None, folds, 0, lambda: None)
    for c in models.LOGISTIC_C_GRID:
        alone = [log_loss(y[mask], LogisticRegression(C=c, **models.LOGISTIC_SOLVER).fit(z[~mask], y[~mask]).predict_proba(z[mask])[:, 1])
                 for mask in folds]
        assert losses[repr(c)] == pytest.approx(np.mean(alone), abs=1e-5)
    assert best == float(min(losses, key=losses.get))
