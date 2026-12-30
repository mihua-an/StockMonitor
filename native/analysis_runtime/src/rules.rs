//! Versioned flow (large/small order) and event rules, owned by settings_api (docs/system-architecture/02 section 5).
//! Rust B reads the ACTIVE revisions from the config store, reports what it applied, and never invents a
//! threshold: an instrument without a matching flow rule reports its classification as unavailable.

use serde::{Deserialize, Serialize};
use market_runtime::config_store::{read_active_revision, RevisionRead};
use market_runtime::wire::money;
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Match {
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub market: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
}

impl Match {
    /// None = no match; Some(specificity) otherwise (code > market > source).
    pub fn score(&self, source: &str, market: &str, code: &str) -> Option<u8> {
        let eq = |want: &Option<String>, have: &str| want.as_ref().is_none_or(|w| w.eq_ignore_ascii_case(have));
        if !(eq(&self.source, source) && eq(&self.market, market) && eq(&self.code, code)) {
            return None;
        }
        Some(self.code.is_some() as u8 * 4 + self.market.is_some() as u8 * 2 + self.source.is_some() as u8)
    }
}

/// Accumulated attack: consecutive same-side prints no more than `episode_gap_ms` apart, whose best opposite price
/// never retreats, form one attack -- one order split into child orders; once its members total the cutoff, every
/// member is large. The three settings are saved together (settings_api validates them; their defaults are its seed's).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct AttackRule {
    pub episode_gap_ms: i64,
    /// Longest attack (first to last print). It is bounded in time as well as by its gaps: a large order split into
    /// child orders completes in seconds; without a cap a busy stock's continuous small buying chains into one.
    pub episode_max_ms: i64,
    /// A print is a member of an attack (counted in its total and sharing its verdict) only when it is itself at
    /// least this fraction of the cutoff: same-second 1-lot prints from unrelated traders chained into a 100-lot
    /// "attack" and were each listed as 大單.
    pub member_min_fraction: f64,
}

/// The three attack settings as a saved rule holds them: all of them or none.
#[derive(Deserialize)]
struct SavedAttack {
    episode_gap_ms: Option<i64>,
    episode_max_ms: Option<i64>,
    member_min_fraction: Option<f64>,
}

/// A rule with some of the three does not parse, and the revision holding it is not used: which attack it means is
/// never filled in here.
fn attack_settings<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<AttackRule>, D::Error> {
    let saved = SavedAttack::deserialize(d)?;
    match (saved.episode_gap_ms, saved.episode_max_ms, saved.member_min_fraction) {
        (None, None, None) => Ok(None),
        (Some(episode_gap_ms), Some(episode_max_ms), Some(member_min_fraction)) =>
            Ok(Some(AttackRule { episode_gap_ms, episode_max_ms, member_min_fraction })),
        _ => Err(serde::de::Error::custom("episode_gap_ms, episode_max_ms and member_min_fraction are set together")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FlowRule {
    pub rule_id: String,
    #[serde(default, rename = "match")]
    pub matcher: Match,
    /// "volume" (source volume units), "amount" (price x volume x unit_size x multiplier, in `currency`) or
    /// "amount_by_price" (an amount that grows with the instrument's reference price: see `cutoff`).
    pub threshold_type: String,
    /// The cutoff of a volume or amount rule; an amount_by_price rule has `price_points` instead.
    #[serde(default)]
    pub threshold: Option<f64>,
    /// amount_by_price: the points the user sets (設定 → 大單), ascending in price. Between two neighbours the amount
    /// follows a power of the price through both (a straight line on log-log axes); below the first point and above
    /// the last the nearest segment continues. The user pins the size at chosen prices -- 50萬 at 10 元, 15 lots at
    /// 50 元, 10 lots at 100 元, 5 lots at 2,250 元 (user 12-04) -- so a dear share needs more money but fewer lots.
    #[serde(default)]
    pub price_points: Vec<PricePoint>,
    #[serde(default)]
    pub unit: String,
    /// Shares per volume unit for amount rules (Taiwan stock lot = 1000).
    #[serde(default = "one")]
    pub unit_size: f64,
    #[serde(default = "one")]
    pub multiplier: f64,
    #[serde(default)]
    pub currency: String,
    /// Prints accumulated into attacks; None = no accumulation: each print is judged alone.
    #[serde(flatten, deserialize_with = "attack_settings")]
    pub attack: Option<AttackRule>,
}

fn one() -> f64 {
    1.0
}

/// One point of an amount_by_price curve: at the reference price `price` (`currency` per share) the cutoff is `amount`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct PricePoint {
    pub price: f64,
    pub amount: f64,
}

/// The amount at `price` on the curve through `points` (ascending prices, positive amounts; settings_api validates
/// them): the segment whose upper point is the first at or above `price`, the last segment above every point. None
/// for fewer than two points or a degenerate segment.
pub fn curve_amount(points: &[PricePoint], price: f64) -> Option<f64> {
    if points.len() < 2 {
        return None;
    }
    let i = points.windows(2).position(|w| price <= w[1].price).unwrap_or(points.len() - 2);
    let (a, b) = (points[i], points[i + 1]);
    let exponent = (b.amount / a.amount).ln() / (b.price / a.price).ln();
    Some(a.amount * (price / a.price).powf(exponent)).filter(|c| c.is_finite() && *c > 0.0)
}

impl FlowRule {
    /// The size a print (or an attack's total) is held to on an instrument whose reference price (參考價) is
    /// `reference`. An amount_by_price rule has none until that price is known: a cutoff is never computed from a
    /// guessed price.
    pub fn cutoff(&self, reference: Option<i64>) -> Option<f64> {
        match self.threshold_type.as_str() {
            "amount_by_price" => curve_amount(&self.price_points, money(reference.filter(|p| *p > 0)?)),
            _ => self.threshold,
        }
    }

    /// A print's size in its cutoff's unit: the traded money for the amount rules, the source's volume otherwise.
    /// `volume` is a decimal quantity in the instrument's unit (market_runtime::volume).
    pub fn size(&self, price: i64, volume: f64) -> f64 {
        match self.threshold_type.as_str() {
            "amount" | "amount_by_price" => money(price) * volume * self.unit_size * self.multiplier,
            _ => volume,
        }
    }
}

/// At the cutoff counts as reaching it; binary noise below it (0.1 + 0.2 lots against 0.3) does not make a print small.
pub fn reaches(size: f64, cutoff: f64) -> bool {
    !market_runtime::volume::lt(size, cutoff)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EventRule {
    pub rule_id: String,
    /// window_move | opening_move (爆量 / volume_spike was removed 10-14: its volume is now 量比 on these events)
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, rename = "match")]
    pub matcher: Match,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub direction: Option<String>,
    /// The event's rank: of several events in one minute, a chart marks the highest (the rule's own setting, so a
    /// renamed or user-written label ranks as configured).
    pub priority: i32,
    #[serde(default)]
    pub window: Option<i32>,
    #[serde(default)]
    pub threshold_pct: Option<f64>,
    #[serde(default)]
    pub reset_ratio: Option<f64>,
    /// [from, to] minutes the rule applies in (e.g. opening window); empty = the whole session.
    #[serde(default)]
    pub active_minutes: Option<(i32, i32)>,
    /// minutes the rule is suppressed in (e.g. the closing auction).
    #[serde(default)]
    pub exclude_minutes: Vec<(i32, i32)>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

fn enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct RuleSet {
    pub flow_revision: Option<u64>,
    pub event_revision: Option<u64>,
    pub flow: Vec<FlowRule>,
    pub events: Vec<EventRule>,
    /// "quote_rule" infers an unknown side from the book in force at the trade; "none" keeps it unknown.
    pub side_inference: String,
}

impl RuleSet {
    pub fn version_label(&self) -> String {
        format!("flow:{}/event:{}", self.flow_revision.map_or("none".into(), |r| format!("r{r}")),
            self.event_revision.map_or("none".into(), |r| format!("r{r}")))
    }

    /// Futu (US stocks, crypto) has no large-order statistics at all (user decision): no minute split,
    /// no per-price split, whatever the rule configuration says.
    pub fn flow_rule(&self, source: &str, market: &str, code: &str) -> Option<&FlowRule> {
        if source.eq_ignore_ascii_case("futu") {
            return None;
        }
        self.flow.iter().filter_map(|r| r.matcher.score(source, market, code).map(|s| (s, r))).max_by_key(|(s, _)| *s).map(|(_, r)| r)
    }

    pub fn event_rules<'a>(&'a self, source: &'a str, market: &'a str, code: &'a str) -> impl Iterator<Item = &'a EventRule> + 'a {
        self.events.iter().filter(move |r| r.enabled && r.matcher.score(source, market, code).is_some())
    }
}

/// The active revision document of a rule domain, read the way A and settings_api read every versioned store.
/// `Ok(None)` only when the domain has no active revision; a store that exists but cannot be read, parsed or
/// matched (a pointer missing beside revisions included) is an error naming the domain -- never "no rules".
fn active(config_root: &Path, domain: &str) -> Result<Option<Value>, String> {
    match read_active_revision(config_root, domain) {
        RevisionRead::Absent => Ok(None),
        RevisionRead::Active(doc) => Ok(Some(doc)),
        RevisionRead::Unusable(reason) => Err(format!("{domain}: {reason}")),
    }
}

/// Load the active flow/event rule revisions. Without a config root (the offline jobs Health starts without one) there
/// are no rules, as with a domain that has no active revision: neither is a problem. A domain
/// whose active revision cannot be read or parsed is a problem (returned, for the status and the caller to act on) and
/// keeps that domain's rules from `previous` -- the set in use when this is a reload; none at startup.
pub fn load(config_root: Option<&Path>, previous: Option<&RuleSet>) -> (RuleSet, Vec<String>) {
    let mut set = RuleSet { side_inference: "quote_rule".into(), ..Default::default() };
    let mut problems = Vec::new();
    let Some(root) = config_root else { return (set, Vec::new()) };
    let keep_flow = |set: &mut RuleSet| if let Some(old) = previous {
        set.flow_revision = old.flow_revision;
        set.flow = old.flow.clone();
        set.side_inference = old.side_inference.clone();
    };
    match active(root, "flow_rules") {
        Ok(None) => {}
        Ok(Some(doc)) => match serde_json::from_value::<Vec<FlowRule>>(doc["values"]["rules"].clone()) {
            Ok(rules) => {
                set.flow_revision = doc["revision"].as_u64();
                set.flow = rules;
                if let Some(s) = doc["values"]["side_inference"].as_str() {
                    set.side_inference = s.to_string();
                }
            }
            Err(e) => {
                problems.push(format!("flow_rules r{:?}: rules do not parse: {e}", doc["revision"].as_u64()));
                keep_flow(&mut set);
            }
        },
        Err(e) => {
            problems.push(e);
            keep_flow(&mut set);
        }
    }
    let keep_events = |set: &mut RuleSet| if let Some(old) = previous {
        set.event_revision = old.event_revision;
        set.events = old.events.clone();
    };
    match active(root, "event_rules") {
        Ok(None) => {}
        Ok(Some(doc)) => match serde_json::from_value::<Vec<EventRule>>(doc["values"]["rules"].clone()) {
            Ok(rules) => {
                set.event_revision = doc["revision"].as_u64();
                set.events = rules;
            }
            Err(e) => {
                problems.push(format!("event_rules r{:?}: rules do not parse: {e}", doc["revision"].as_u64()));
                keep_events(&mut set);
            }
        },
        Err(e) => {
            problems.push(e);
            keep_events(&mut set);
        }
    }
    for problem in &problems {
        eprintln!("[analysis_runtime] rules: {problem}");
    }
    (set, problems)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_most_specific_flow_rule_wins_and_amount_rules_use_unit_size() {
        let set = RuleSet {
            flow: vec![
                FlowRule { rule_id: "mkt".into(), matcher: Match { source: Some("shioaji".into()), market: Some("STK".into()), code: None },
                    threshold_type: "volume".into(), threshold: Some(100.0), unit: "lot".into(), unit_size: 1000.0, multiplier: 1.0, currency: "TWD".into(), price_points: Vec::new(), attack: None },
                FlowRule { rule_id: "2330".into(), matcher: Match { source: Some("shioaji".into()), market: Some("STK".into()), code: Some("2330".into()) },
                    threshold_type: "amount".into(), threshold: Some(10_000_000.0), unit: "lot".into(), unit_size: 1000.0, multiplier: 1.0, currency: "TWD".into(), price_points: Vec::new(), attack: None },
            ],
            ..Default::default()
        };
        let r = set.flow_rule("shioaji", "STK", "2330").unwrap();
        assert_eq!(r.rule_id, "2330");
        let cutoff = r.cutoff(None).unwrap();
        assert!(reaches(r.size(10_000_000, 10.0), cutoff), "1000 x 10 lots x 1000 shares = 10M");
        assert!(!reaches(r.size(10_000_000, 9.0), cutoff));
        assert_eq!(set.flow_rule("shioaji", "STK", "2317").unwrap().rule_id, "mkt");
        assert!(set.flow_rule("futu", "US", "AAPL").is_none(), "no rule, no guess");
    }

    #[test]
    fn an_amount_by_price_cutoff_runs_through_every_point_and_needs_a_reference_price() {
        // User 12-04: 50萬 at 10 元, 15 lots at 50 元, 10 lots at 100 元, 5 lots at 2,250 元.
        let rule: FlowRule = serde_json::from_value(json!({"rule_id": "tw", "threshold_type": "amount_by_price",
            "price_points": [{"price": 10.0, "amount": 500_000.0}, {"price": 50.0, "amount": 750_000.0},
                             {"price": 100.0, "amount": 1_000_000.0}, {"price": 2250.0, "amount": 11_250_000.0}],
            "unit": "lot", "unit_size": 1000, "currency": "TWD"})).unwrap();
        // References are in the wire's fixed point: 10 元 = 100_000.
        let at = |yuan: f64| rule.cutoff(Some((yuan * 10_000.0) as i64)).unwrap();
        let lots = |yuan: f64| at(yuan) / (yuan * 1000.0);
        assert!((at(10.0) - 500_000.0).abs() < 1e-3, "50萬 at 10 元");
        assert!((lots(50.0) - 15.0).abs() < 1e-9 && (lots(100.0) - 10.0).abs() < 1e-9, "{} {}", lots(50.0), lots(100.0));
        assert!((lots(2250.0) - 5.0).abs() < 1e-9, "5 lots of a 2,250 元 share: {}", lots(2250.0));
        // Between 50 and 100 元 the segment through those two points: 68.9 元 calls for 85.7萬.
        assert!((at(68.9) - 857_000.0).abs() < 1_000.0, "{}", at(68.9));
        assert!(at(20.0) > at(10.0) && at(20.0) < at(50.0) && lots(20.0) < lots(10.0), "{}", at(20.0));
        assert!(at(10_000.0) > at(2250.0) && at(5.0) < at(10.0) && lots(5.0) > lots(10.0), "beyond the ends the end segments go on");
        assert!((rule.size(1_000_000, 50.0) - 5_000_000.0).abs() < 1e-6, "50 lots of a 100 元 share is 500萬");
        assert_eq!(rule.cutoff(None), None, "no reference price, no cutoff");
        assert_eq!(rule.cutoff(Some(0)), None);
        let mut one_point = rule.clone();
        one_point.price_points.truncate(1);
        assert_eq!(one_point.cutoff(Some(100_000)), None, "one point is no curve");
    }

    #[test]
    fn a_damaged_rule_domain_is_a_problem_and_a_reload_keeps_the_rules_in_use() {
        let root = std::env::temp_dir().join(format!("b-rules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let write = |domain: &str, pointer: &str, revision: Option<&str>| {
            let dir = root.join(domain);
            std::fs::create_dir_all(dir.join("revisions")).unwrap();
            std::fs::write(dir.join("pointer.json"), pointer).unwrap();
            if let Some(revision) = revision {
                std::fs::write(dir.join("revisions").join("r000001.json"), revision).unwrap();
            }
        };
        // No domain at all: no rules, no problem.
        let (empty, problems) = load(Some(&root), None);
        assert!(problems.is_empty() && empty.flow.is_empty() && empty.flow_revision.is_none());
        let rule = r#"{"rule_id":"all","match":{},"threshold_type":"volume","threshold":50,"unit":"lot","unit_size":1000}"#;
        write("flow_rules", r#"{"active":1}"#, Some(&format!(r#"{{"revision":1,"values":{{"rules":[{rule}]}}}}"#)));
        let (good, problems) = load(Some(&root), None);
        assert!(problems.is_empty(), "{problems:?}");
        assert_eq!((good.flow.len(), good.flow_revision), (1, Some(1)));
        for (pointer, revision) in [(r#"{"active":1"#, None), (r#"{"active":"one"}"#, None), (r#"{"active":2}"#, None),
                                    (r#"{"active":1}"#, Some(r#"{"revision":1,"values":{"rules":[{"rule_id":5}]}}"#)),
                                    (r#"{"active":1}"#, Some(r#"{"revision":7,"values":{"rules":[]}}"#))] {
            write("flow_rules", pointer, revision);
            let (reloaded, problems) = load(Some(&root), Some(&good));
            assert_eq!(problems.len(), 1, "{pointer} {revision:?}");
            assert!(problems[0].contains("flow_rules"), "{problems:?}");
            assert_eq!(reloaded.flow, good.flow, "the rules in use are kept");
            assert_eq!(reloaded.flow_revision, Some(1));
            let (startup, problems) = load(Some(&root), None);
            assert!(startup.flow.is_empty() && !problems.is_empty(), "at startup there is nothing to keep; the problem is reported");
        }
        // A pointer missing beside revisions is a damaged store, not "no rules".
        write("flow_rules", r#"{"active":1}"#, Some(&format!(r#"{{"revision":1,"values":{{"rules":[{rule}]}}}}"#)));
        std::fs::remove_file(root.join("flow_rules").join("pointer.json")).unwrap();
        let (reloaded, problems) = load(Some(&root), Some(&good));
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert!(problems[0].starts_with("flow_rules: pointer missing"), "{problems:?}");
        assert_eq!(reloaded.flow, good.flow);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_event_rule_states_its_priority() {
        let rule = json!({"rule_id": "win1_up", "type": "window_move", "window": 1, "direction": "up", "threshold_pct": 0.8, "label": "1分急拉"});
        assert!(serde_json::from_value::<EventRule>(rule.clone()).is_err(), "no priority is not read as some default rank");
        let mut ranked = rule;
        ranked["priority"] = json!(400);
        assert_eq!(serde_json::from_value::<EventRule>(ranked).unwrap().priority, 400);
    }

    #[test]
    fn a_rules_three_attack_settings_come_together_or_not_at_all() {
        let rule = json!({"rule_id": "tw", "match": {"source": "shioaji", "market": "STK"}, "threshold_type": "volume", "threshold": 100.0});
        assert_eq!(serde_json::from_value::<FlowRule>(rule.clone()).unwrap().attack, None, "each print judged alone");
        let mut whole = rule.clone();
        for (key, value) in [("episode_gap_ms", json!(1500)), ("episode_max_ms", json!(3000)), ("member_min_fraction", json!(0.5))] {
            whole[key] = value;
        }
        let read: FlowRule = serde_json::from_value(whole.clone()).unwrap();
        assert_eq!(read.attack, Some(AttackRule { episode_gap_ms: 1500, episode_max_ms: 3000, member_min_fraction: 0.5 }));
        // large_order::identity hashes a rule as written here: another layout makes every stored large volume another quantity.
        assert_eq!(json!(read), json!({"rule_id": "tw", "match": {"source": "shioaji", "market": "STK", "code": null}, "threshold_type": "volume",
            "threshold": 100.0, "price_points": [], "unit": "", "unit_size": 1.0, "multiplier": 1.0, "currency": "",
            "episode_gap_ms": 1500, "episode_max_ms": 3000, "member_min_fraction": 0.5}));
        for missing in ["episode_gap_ms", "episode_max_ms", "member_min_fraction"] {
            let mut partial = whole.clone();
            partial.as_object_mut().unwrap().remove(missing);
            let error = serde_json::from_value::<FlowRule>(partial).unwrap_err().to_string();
            assert!(error.contains("are set together"), "{missing}: {error}");
        }
    }

    #[test]
    fn futu_never_gets_a_large_order_rule_even_when_one_is_configured() {
        let any_source = FlowRule { rule_id: "all".into(), matcher: Match { source: None, market: None, code: None },
            threshold_type: "volume".into(), threshold: Some(100.0), unit: "share".into(), unit_size: 1.0, multiplier: 1.0, currency: "USD".into(),
            price_points: Vec::new(), attack: None };
        let futu_rule = FlowRule { rule_id: "futu".into(), matcher: Match { source: Some("futu".into()), market: Some("US".into()), code: None }, ..any_source.clone() };
        let set = RuleSet { flow: vec![any_source, futu_rule], ..Default::default() };
        assert!(set.flow_rule("futu", "US", "NOK").is_none());
        assert!(set.flow_rule("FUTU", "CC", "BTCUSD").is_none());
        assert_eq!(set.flow_rule("shioaji", "STK", "2330").unwrap().rule_id, "all");
    }
}
