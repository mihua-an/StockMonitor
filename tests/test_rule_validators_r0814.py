"""The flow/event rule validators never crash on a malformed element and refuse values Rust B cannot use."""
from __future__ import annotations

import pytest

from api.routes.config_routes import seed_defaults, validate_event_rules, validate_flow_rules
from config.config_revisions import ConfigRevisionStore


def codes(problems):
    return {p["code"] for p in problems}


def test_seeded_defaults_are_valid(tmp_path):
    seed_defaults(tmp_path)
    for domain, validate in (("flow_rules", validate_flow_rules), ("event_rules", validate_event_rules)):
        values = ConfigRevisionStore(tmp_path, domain).latest()["values"]
        assert validate(values) == [], domain


@pytest.mark.parametrize("validate", [validate_flow_rules, validate_event_rules])
def test_non_object_elements_are_problems_not_crashes(validate):
    assert "INVALID_RULE" in codes(validate({"rules": ["x", 3, None]}))


@pytest.mark.parametrize("rule, code", [
    ({"type": "window_move", "window": 1, "threshold_pct": -1}, "THRESHOLD_PCT"),
    ({"type": "window_move", "window": 1, "threshold_pct": "1.5"}, "THRESHOLD_PCT"),
    ({"type": "window_move", "window": True, "threshold_pct": 1.0}, "WINDOW_MOVE"),
    ({"type": "opening_move"}, "THRESHOLD_PCT"),
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0, "reset_ratio": 2}, "RESET_RATIO"),
    # 爆量 (volume_spike) was removed 10-14: its volume is 量比 on the price events; the type is refused.
    ({"type": "volume_spike", "ratio": 3.0}, "TYPE"),
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0, "direction": "sideways"}, "DIRECTION"),
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0, "exclude_minutes": [[900, 800]]}, "EXCLUDE_MINUTES"),
    # The marker rank is the rule's own (Rust B rules.rs EventRule::priority): never a default, never a string.
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0}, "PRIORITY"),
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0, "priority": "400"}, "PRIORITY"),
    ({"type": "window_move", "window": 1, "threshold_pct": 1.0, "priority": True}, "PRIORITY"),
])
def test_event_values_rust_b_cannot_use_are_refused(rule, code):
    assert code in codes(validate_event_rules({"rules": [{"rule_id": "r", **rule}]}))


@pytest.mark.parametrize("threshold", [-1, 0, True, "5", float("nan"), float("inf")])
def test_flow_threshold_must_be_a_real_positive_number(threshold):
    rule = {"rule_id": "r", "threshold_type": "volume", "threshold": threshold}
    assert "THRESHOLD" in codes(validate_flow_rules({"rules": [rule]}))


def test_every_field_rust_b_reads_is_checked_with_its_type():
    """unit_size, multiplier, unit, currency, match members and an event's label/window/reset_ratio -- one of
    another type made Rust B unable to read the whole revision."""
    from api.routes.config_routes import validate_event_rules, validate_flow_rules

    flow = {"rule_id": "f", "threshold_type": "amount", "threshold": 1, "currency": "TWD", "unit_size": 1000}
    assert validate_flow_rules({"rules": [flow]}) == []
    codes = lambda problems: sorted(p["code"] for p in problems)
    assert codes(validate_flow_rules({"rules": [{**flow, "unit_size": 0}]})) == ["FIELD_TYPE"]
    assert codes(validate_flow_rules({"rules": [{**flow, "multiplier": "2"}]})) == ["FIELD_TYPE"]
    assert codes(validate_flow_rules({"rules": [{**flow, "unit": 5}]})) == ["FIELD_TYPE"]
    assert codes(validate_flow_rules({"rules": [{**flow, "match": {"code": 2330}}]})) == ["MATCH_FIELD"]
    assert codes(validate_flow_rules({"rules": [{**flow, "match": {"symbol": "2330"}}]})) == ["MATCH_FIELD"]
    event = {"rule_id": "e", "type": "window_move", "window": 1, "threshold_pct": 1.0, "priority": 400}
    assert validate_event_rules({"rules": [event]}) == []
    assert codes(validate_event_rules({"rules": [{**event, "label": 3}]})) == ["FIELD_TYPE"]
    assert "FIELD_TYPE" in codes(validate_event_rules({"rules": [{**event, "reset_ratio": "x"}]}))


@pytest.mark.parametrize("validate, base", [
    (validate_flow_rules, {"threshold_type": "volume", "threshold": 10}),
    (validate_event_rules, {"type": "opening_move", "threshold_pct": 1.0}),
])
@pytest.mark.parametrize("rule_id", [7, 1.5, True, ["r"], {"id": "r"}, "", "   "])
def test_rule_id_is_a_non_empty_string(validate, base, rule_id):
    # rule_id is a String in Rust B: a number there failed the whole revision while str() made it pass here.
    assert "RULE_ID" in codes(validate({"rules": [{"rule_id": rule_id, **base}]}))


@pytest.mark.parametrize("rule", [
    {"type": "opening_move", "threshold_pct": 1.0, "window": 2 ** 31},
    {"type": "opening_move", "threshold_pct": 1.0, "window": -(2 ** 31) - 1},
    {"type": "window_move", "window": 1, "threshold_pct": 10 ** 400},
])
def test_integers_and_numbers_outside_rust_b_types_are_refused(rule):
    # window is i32 in Rust B; a number too large for an f64 is refused, not a crash.
    assert validate_event_rules({"rules": [{"rule_id": "r", **rule}]}) != []


def test_a_flow_number_too_large_for_a_float_is_a_problem_not_a_crash():
    problems = validate_flow_rules({"rules": [{"rule_id": "r", "threshold_type": "volume", "threshold": 10 ** 400,
                                               "episode_gap_ms": 10, "member_min_fraction": 10 ** 400}]})
    assert {"THRESHOLD", "MEMBER_MIN_FRACTION"} <= codes(problems)


@pytest.mark.parametrize("missing, code", [("episode_max_ms", "EPISODE_MAX"), ("member_min_fraction", "MEMBER_MIN_FRACTION"),
                                           ("episode_gap_ms", "EPISODE_GAP")])
def test_an_attack_with_one_of_its_settings_left_out_is_refused(missing, code):
    rule = {key: value for key, value in CURVE.items() if key != missing}
    assert codes(validate_flow_rules({"rules": [rule]})) == {code}
    alone = {key: value for key, value in CURVE.items() if key not in ("episode_gap_ms", "episode_max_ms", "member_min_fraction")}
    assert validate_flow_rules({"rules": [alone]}) == [], "none of them: each print is judged alone"


POINTS = [{"price": 10.0, "amount": 500_000.0}, {"price": 50.0, "amount": 750_000.0},
          {"price": 100.0, "amount": 1_000_000.0}, {"price": 2250.0, "amount": 11_250_000.0}]
CURVE = {"rule_id": "tw", "threshold_type": "amount_by_price", "price_points": POINTS, "unit": "lot", "unit_size": 1000,
         "currency": "TWD", "episode_gap_ms": 1500, "episode_max_ms": 3000, "member_min_fraction": 0.5}


def test_the_seeded_price_curve_is_valid():
    from api.routes.config_routes import _seed_flow_rules

    assert validate_flow_rules({"rules": [CURVE]}) == []
    seeded = _seed_flow_rules()
    assert validate_flow_rules(seeded) == []
    assert seeded["rules"][0]["price_points"] == POINTS, "the user's 12-04 points"


@pytest.mark.parametrize("change, code", [
    ({"price_points": POINTS[:1]}, "PRICE_POINTS"),
    ({"price_points": None}, "PRICE_POINTS"),
    ({"price_points": [POINTS[1], POINTS[0]]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": 10.0, "amount": 600_000.0}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": 50.0, "amount": 400_000.0}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": 0, "amount": 600_000.0}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": "50", "amount": 600_000.0}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": 50.0}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], {"price": 50.0, "amount": 600_000.0, "lots": 12}]}, "PRICE_POINTS"),
    ({"price_points": [POINTS[0], 50.0]}, "PRICE_POINTS"),
    ({"threshold": 500_000.0}, "PRICE_CURVE"),
    ({"currency": ""}, "CURRENCY"),
    # The attack's three settings come together: Rust B fills none of them in (rules.rs attack_settings).
    ({"episode_max_ms": None}, "EPISODE_MAX"),
    ({"member_min_fraction": None}, "MEMBER_MIN_FRACTION"),
    ({"episode_gap_ms": None}, "EPISODE_GAP"),
])
def test_a_price_curve_rust_b_cannot_draw_is_refused(change, code):
    # Rust B draws a power of the price between each two neighbouring points (rules.rs curve_amount): it needs two
    # points or more, prices rising, and a cutoff that never falls as the price rises.
    assert code in codes(validate_flow_rules({"rules": [{**CURVE, **change}]}))


def test_only_a_price_curve_rule_carries_points_and_only_an_attack_its_member_fraction():
    volume = {"rule_id": "v", "threshold_type": "volume", "threshold": 50}
    assert "PRICE_CURVE" in codes(validate_flow_rules({"rules": [{**volume, "price_points": POINTS}]}))
    assert "THRESHOLD" in codes(validate_flow_rules({"rules": [{"rule_id": "v", "threshold_type": "amount", "currency": "TWD"}]}))
    assert "EPISODE_GAP" in codes(validate_flow_rules({"rules": [{**volume, "member_min_fraction": 0.5}]}))
