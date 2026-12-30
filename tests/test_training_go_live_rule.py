"""Which winner goes live: the mean over the last five complete dates against the constant and the volatility model."""
from __future__ import annotations

import json
import subprocess
import sys

import pytest

from service.analysis.online_training import models, promotion
from service.analysis.online_training import trainer as trainer_module
from service.analysis.online_training.registry import KEEP_VALIDATION_DAYS, VALIDATION_DAYS_FILE, OnlineModelRegistry
from service.analysis.online_training.trainer import ONLINE_V2_COLUMNS, ONLINE_V2_RECIPE, OnlineModelTrainer
from tests.online_training_fixtures import DATES
from tests.support.online_training_store import store  # noqa: F401  -- the module-scoped dataset fixture

KINDS = ("logistic", "lightgbm")


def _days(count=5, **losses):
    base = {"logistic": 0.62, "lightgbm": 0.60, "volatility": 0.61, "constant": 0.70}
    return {f"2026-12-{i + 1:02d}": {**base, **losses} for i in range(count)}


def test_the_mean_over_five_days_decides_not_the_last_day():
    days = _days()
    # On the last day alone LR wins and LightGBM loses to both baselines.
    days["2026-12-05"] = {"logistic": 0.5, "lightgbm": 0.72, "volatility": 0.6, "constant": 0.7}
    days["2026-12-01"]["lightgbm"] = 0.45
    decision = promotion.decide(days, KINDS)
    assert (decision["winner"], decision["reason"]) == ("lightgbm", None)
    assert decision["mean"]["lightgbm"] == pytest.approx((0.45 + 3 * 0.6 + 0.72) / 5)


def test_a_winner_no_better_than_a_baseline_does_not_go_live():
    assert promotion.decide(_days(volatility=0.59), KINDS)["reason"] == promotion.BELOW_VOLATILITY
    assert promotion.decide(_days(volatility=0.59, constant=0.58), KINDS)["reason"] == promotion.BELOW_BASELINE
    assert promotion.decide(_days(volatility=0.60 + 1e-9), KINDS)["reason"] == promotion.BELOW_VOLATILITY, "rounding is not better"
    assert promotion.decide(_days(volatility=0.601), KINDS)["reason"] is None


def test_fewer_judged_days_than_five_are_no_evidence():
    decision = promotion.decide(_days(4), KINDS)
    assert (decision["winner"], decision["reason"], decision["mean"]) == (None, promotion.TOO_FEW_DAYS, {})
    unjudged = _days()
    del unjudged["2026-12-03"]["volatility"]
    decision = promotion.decide(unjudged, KINDS)
    assert (decision["reason"], decision["days_judged"]) == (promotion.TOO_FEW_DAYS, 4)
    # A candidate that is missing on one date, or from this run, is not chosen; the other is.
    missing = _days()
    del missing["2026-12-03"]["lightgbm"]
    assert promotion.decide(missing, KINDS)["winner"] == "logistic"
    assert promotion.decide(_days(), ("logistic",))["winner"] == "logistic"


def test_the_judged_dates_are_the_last_five_complete_ones_with_an_earlier_one_to_train_on():
    split = {"kind": "by_date", "train": [f"d{i}" for i in range(1, 8)], "validation": ["d8"], "test": ["d5x"]}
    assert promotion.judged_dates(split) == ["d4", "d5", "d6", "d7", "d8"]
    assert promotion.judged_dates({**split, "train": ["d1", "d2"]}) == ["d2", "d8"]
    assert promotion.judged_dates({"kind": "by_time_80_20", "dates": ["d1"]}) == []


def test_the_volatility_model_s_columns_are_all_in_the_feature_spec(store):
    _root, _directory, manifest, _exporter = store
    assert set(promotion.VOLATILITY_COLUMNS) <= set(manifest["numeric_columns"][:ONLINE_V2_COLUMNS])


@pytest.fixture
def two_judged_dates(store, monkeypatch):
    """The store's three dates all complete, and two judged dates enough: the last one and one before it."""
    monkeypatch.setattr(trainer_module, "split_by_date", lambda dates, _only=(): {
        "kind": "by_date", "train": list(dates)[:-1], "validation": list(dates)[-1:], "test": []})
    monkeypatch.setattr(promotion, "DAYS", 2)
    fitted, real = [], models.fit
    monkeypatch.setattr(models, "fit", lambda kind, x, *a, **k: fitted.append((kind, x.shape)) or real(kind, x, *a, **k))
    return store[1], fitted


def _train(registry, directory, **kwargs):
    return OnlineModelTrainer(registry).train(directory, horizons_minutes=[3], directions=["up"], **kwargs)["slots"]["3m_up"]


def test_a_date_without_recorded_losses_is_judged_once_on_the_dates_before_it(two_judged_dates, tmp_path):
    directory, fitted = two_judged_dates
    registry, steps = OnlineModelRegistry(tmp_path / "reg"), []
    result = _train(registry, directory, progress=lambda _i, _n, step, detail=None: steps.append(step))
    decision = result["decision"]
    assert list(decision["losses"]) == [DATES[1], DATES[2]] and decision["reason"] != promotion.TOO_FEW_DAYS
    assert all(set(day) == {"logistic", "lightgbm", "constant", "volatility"} for day in decision["losses"].values())
    record = registry.validation_days()
    assert {date: entry["3m_up"]["losses"] for date, entry in record.items()} == decision["losses"]
    assert [entry["3m_up"]["trained_dates"] for entry in record.values()] == [1, 2]
    widths = [shape[1] for kind, shape in fitted if kind == "lightgbm"]
    assert widths == [ONLINE_V2_COLUMNS, ONLINE_V2_COLUMNS, 15, 15], "the run's own, then the earlier date's and its baseline, then its baseline"
    # The earlier date is judged as its own daily run would have: the same numbers as a run that ends on it.
    alone = OnlineModelRegistry(tmp_path / "alone")
    trainer_module.split_by_date = lambda dates, _only=(): {
        "kind": "by_date", "train": list(dates)[:1], "validation": list(dates)[1:2], "test": list(dates)[2:]}
    assert _train(alone, directory)["decision"]["losses"][DATES[1]] == pytest.approx(decision["losses"][DATES[1]], abs=1e-9)
    assert f"train 3m_up logistic {DATES[1]}" in steps and f"train 3m_up volatility {DATES[1]}" in steps and "train 3m_up volatility" in steps


def test_the_next_run_takes_the_recorded_losses_unless_the_method_changed(two_judged_dates, tmp_path, monkeypatch):
    directory, fitted = two_judged_dates
    registry = OnlineModelRegistry(tmp_path / "reg")
    first = _train(registry, directory)["decision"]
    assert len(fitted) == 6
    fitted.clear()
    assert _train(registry, directory)["decision"] == first and len(fitted) == 3, "two candidates and the baseline of its own date"
    fitted.clear()
    monkeypatch.setattr(models, "LIGHTGBM", {**models.LIGHTGBM, "n_estimators": 5})
    _train(registry, directory)
    assert len(fitted) == 6, "the earlier date is measured again"
    # A damaged record is not evidence: it is measured again.
    (registry.root / VALIDATION_DAYS_FILE).write_text("{", encoding="utf-8")
    fitted.clear()
    _train(registry, directory)
    assert len(fitted) == 6 and set(registry.validation_days()) == {DATES[1], DATES[2]}


def test_a_date_a_candidate_failed_on_is_not_recorded(two_judged_dates, tmp_path, monkeypatch):
    directory, fitted = two_judged_dates
    registry, real = OnlineModelRegistry(tmp_path / "reg"), models.fit

    def no_lightgbm(kind, *args, **kwargs):
        if kind == "lightgbm":
            raise OSError("lib_lightgbm.dll: the specified module could not be found")
        return real(kind, *args, **kwargs)

    with monkeypatch.context() as broken:
        broken.setattr(models, "fit", no_lightgbm)
        result = _train(registry, directory)
    assert result["status"] == "TRAINED" and result["decision"]["reason"] == promotion.TOO_FEW_DAYS and not result["promoted"]
    assert registry.validation_days() == {}
    assert _train(registry, directory)["decision"]["reason"] != promotion.TOO_FEW_DAYS


def test_the_method_covers_everything_the_losses_come_from():
    dataset = {"feature_spec": {"schema_digest": "a"}, "label_policy": {"version": "v2"}}
    base = promotion.method(dataset, ONLINE_V2_RECIPE)
    assert promotion.method(json.loads(json.dumps(dataset)), ONLINE_V2_RECIPE) == base
    assert promotion.method({**dataset, "feature_spec": {"schema_digest": "b"}}, ONLINE_V2_RECIPE) != base
    assert promotion.method({**dataset, "label_policy": {"version": "v3"}}, ONLINE_V2_RECIPE) != base
    assert promotion.method(dataset, trainer_module.RECIPE) != base


def test_only_the_newest_validation_days_are_kept(tmp_path):
    registry = OnlineModelRegistry(tmp_path)
    for i in range(KEEP_VALIDATION_DAYS + 3):
        registry.note_validation_day(f"2026-{1 + i // 28:02d}-{1 + i % 28:02d}", "3m_up", {"losses": {}})
    registry.note_validation_day("2026-01-23", "3m_down", {"losses": {}})
    record = registry.validation_days()
    assert len(record) == KEEP_VALIDATION_DAYS and min(record) == "2026-01-04" and set(record["2026-01-23"]) == {"3m_up", "3m_down"}


def test_the_apis_do_not_load_the_training_libraries_for_the_rule():
    code = ("import sys, service.analysis.online_training.registry, service.analysis.online_training.promotion; "
            "print([m for m in ('pandas', 'sklearn', 'lightgbm') if m in sys.modules])")
    assert subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout.strip() == "[]"
