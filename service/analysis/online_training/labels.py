"""Labels for online-v2 samples, per prediction horizon from the authority.

The price path after each sample is Rust B's (future-path-v1, computed in the same pass as the features, see
native/analysis_runtime/src/dataset.rs): per horizon h, either state OK with ``max`` / ``min`` = the extreme of the
key's own prints in (t, t+h] relative to the sample's last_price, or a state saying why there is no path. This module
only applies the barriers (label-online-v2):

* label_up_{h}m   = 1 when max >= barrier_up,   else 0;
* label_down_{h}m = 1 when min <= barrier_down, else 0;
* NOT AVAILABLE (NaN) -- never a 0 -- when the state is not OK (TAIL_INSUFFICIENT, NO_FUTURE_PRICE, NO_PRICE).

Each horizon is labelled from its own window: changing the horizon never reuses another's label.
"""
from __future__ import annotations

from typing import Any

import numpy as np

from config.settings import LABEL_BARRIER_DOWN, LABEL_BARRIER_UP

LABEL_POLICY: dict[str, Any] = {
    "version": "label-online-v2",
    "barrier_up": LABEL_BARRIER_UP,
    "barrier_down": LABEL_BARRIER_DOWN,
    "path": "future-path-v1 (Rust B): the key's own prints in (t, t+h], non-simtrade trade.price, quote.current > 0",
    "unavailable": ["TAIL_INSUFFICIENT", "NO_FUTURE_PRICE", "NO_PRICE"],
}

MINUTE_NS = 60_000_000_000


def label_columns(minutes: int) -> tuple[str, str]:
    return f"label_up_{int(minutes)}m", f"label_down_{int(minutes)}m"


def labels(state: np.ndarray, high: np.ndarray, low: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(up, down, state) of every sample's future path at one horizon: `state` None where B sent no path, `high` / `low`
    the path's extremes (NaN when it has none)."""
    high, low = np.asarray(high, dtype=float), np.asarray(low, dtype=float)
    states = np.where(np.equal(state, None), "NO_PATH", state).astype(str)
    states[(states == "OK") & (np.isnan(high) | np.isnan(low))] = "NO_PATH"
    known = states == "OK"
    up = np.where(known, (high >= LABEL_POLICY["barrier_up"]).astype(float), np.nan)
    down = np.where(known, (low <= LABEL_POLICY["barrier_down"]).astype(float), np.nan)
    return up, down, states
