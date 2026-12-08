"""Tunable parameters, grouped by domain (AGENTS.md section 3).

Install defaults only. The trade-flow rule values that the
user can edit are versioned by settings_api (the `flow_rules` domain -- LARGE_ORDER_* below is only the seed of its
first revision); process lifecycle timeouts belong to Health; market-data capacity belongs to
market_runtime. Nothing here is read on the per-event market path.
"""
from __future__ import annotations


# --- Trade-flow classification (install defaults; see module docstring) ---------------------------------------
# A Taiwan stock print is large when its money reaches the cutoff the day's reference price calls for, or when the
# same-side attack it belongs to (prints <= LARGE_ORDER_EPISODE_GAP_MS apart, best price not retreating) adds up to
# it. The cutoff is a curve through (reference price, amount) points, a power of the price between two neighbours:
# retail money grows with the share price, but slower. An attack's member is a print of at least
# LARGE_ORDER_MEMBER_MIN_FRACTION of the cutoff. These seed the first flow_rules revision (the user edits the active
# one in 設定 → 大單); Rust B applies the active one (it is the only large-order classifier).
# User 12-04: 10 TWD -> 500k, 50 TWD -> 15 lots, 100 TWD -> 10 lots, 2250 TWD -> 5 lots; member at half the cutoff.
LARGE_ORDER_PRICE_POINTS = ((10.0, 500_000.0), (50.0, 750_000.0), (100.0, 1_000_000.0), (2250.0, 11_250_000.0))
LARGE_ORDER_MEMBER_MIN_FRACTION = 0.5
LARGE_ORDER_EPISODE_GAP_MS = 1500
LARGE_ORDER_EPISODE_MAX_MS = 3000

# --- Model training labels (label-online-v2; when and what to train is config/model_training.json) --------------
LABEL_BARRIER_UP = 0.010
LABEL_BARRIER_DOWN = -0.005

