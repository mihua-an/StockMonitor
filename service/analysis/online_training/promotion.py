"""Whether a run's winner goes live, decided on the last DAYS complete trading dates and not on one.

Each of those dates is judged as the daily run judges its validation date: both candidates fitted on the complete dates
before it only, and their log loss on it. Two baselines are judged the same way: ``constant``, the training rows'
positive ratio for every row, and ``volatility``, a LightGBM model that reads only VOLATILITY_COLUMNS -- how much each
stock has been moving. The winner is the candidate with the lowest mean over the DAYS dates, and it goes live only when
that mean is below both baselines' means. A single day decided nothing: 99 to 100% of the winners beat the constant,
and they were no better the day after than the volatility model. On this rule 65% go live, and the day after those lose
1.4% less than the volatility model while the others lose 0.9% more (user 12-26; docs/decisions.md).

A date's losses are kept (``registry.validation_days``), so a run judges only the dates it has none for: its own, and
the earlier ones after a missed run or when ``method`` changed. A date that could not be judged is no evidence, and with
fewer than DAYS judged dates nothing goes live.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Iterable

DAYS = 5
CONSTANT, VOLATILITY = "constant", "volatility"
VOLATILITY_COLUMNS = (
    "range_1m", "range_3m", "range_5m", "range_10m", "range_15m", "range_30m", "range_60m", "range_today",
    "ret_std_5m", "ret_std_10m", "ret_std_15m", "ret_std_30m", "ret_std_60m", "ret_std_today", "atr_14d")
RULE = (f"a run's winner (the lowest mean validation log loss over the last {DAYS} complete dates) goes live when that mean "
        "is below the constant's and the volatility model's, else the slot keeps its model")
TOO_FEW_DAYS, BELOW_BASELINE, BELOW_VOLATILITY = "TOO_FEW_DAYS", "BELOW_BASELINE", "BELOW_VOLATILITY"
# A model that found nothing to split on is the constant itself, a few 1e-9 either way in float32: that is not better.
ROUNDING = 1e-6


def method(dataset: dict[str, Any], recipe: Any) -> str:
    """What a date's losses were measured with: they are compared only with losses measured the same way."""
    # Only a run needs it: the APIs read this module's names and must not hold pandas and scikit-learn (models.py).
    from service.analysis.online_training import models

    return hashlib.sha256(json.dumps({
        "feature_spec": dataset["feature_spec"].get("schema_digest"), "label_policy": dataset["label_policy"],
        "recipe": recipe.__dict__, "candidates": models.CANDIDATES, "category_inputs": models.CATEGORY_INPUTS,
        "lightgbm": models.LIGHTGBM, "logistic": [models.LOGISTIC_C_GRID, models.LOGISTIC_FOLDS],
        "volatility": VOLATILITY_COLUMNS}, sort_keys=True, default=str).encode()).hexdigest()[:16]


def judged_dates(split: dict[str, Any]) -> list[str]:
    """The complete dates the decision needs, oldest first and the run's validation date last. A run split by time has
    none: one complete date has no earlier one to train on."""
    if split.get("kind") != "by_date":
        return []
    complete = [*split["train"], *split["validation"]]
    return complete[1:][-DAYS:]


def decide(losses: dict[str, dict[str, float]], kinds: Iterable[str]) -> dict[str, Any]:
    """The decision on one slot. ``losses``: the judged dates' {candidate or baseline: log loss}; ``kinds``: the
    candidates this run has. ``winner`` is None when no candidate was judged on every date; ``reason`` is None when it
    goes live, else why not."""
    needed = {d: day for d, day in losses.items() if CONSTANT in day and VOLATILITY in day}
    mean = {}
    if len(needed) >= DAYS:
        for name in (*kinds, CONSTANT, VOLATILITY):
            if all(name in day for day in needed.values()):
                mean[name] = sum(day[name] for day in needed.values()) / len(needed)
    judged = [kind for kind in kinds if kind in mean]
    winner = min(judged, key=mean.get) if judged else None
    if winner is None:
        reason = TOO_FEW_DAYS
    elif not mean[winner] < mean[CONSTANT] - ROUNDING:
        reason = BELOW_BASELINE
    elif not mean[winner] < mean[VOLATILITY] - ROUNDING:
        reason = BELOW_VOLATILITY
    else:
        reason = None
    return {"winner": winner, "reason": reason, "days_needed": DAYS, "days_judged": len(needed), "losses": losses, "mean": mean}


def explain(decision: dict[str, Any]) -> str:
    """Why the winner did not go live, in words."""
    mean, winner = decision.get("mean") or {}, decision.get("winner")
    if decision.get("reason") == TOO_FEW_DAYS or winner not in mean:
        return (f"no candidate was judged on {decision.get('days_needed')} complete dates "
                f"({decision.get('days_judged')} have both baselines)")
    name = CONSTANT if decision["reason"] == BELOW_BASELINE else VOLATILITY
    baseline = "constant baseline" if name == CONSTANT else "volatility model"
    return (f"{winner}'s mean log loss over {len(decision['losses'])} dates {mean[winner]:.4f} is not below the "
            f"{baseline}'s {mean[name]:.4f}")
