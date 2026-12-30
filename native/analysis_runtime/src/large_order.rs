//! Whether a print is a large order (大單) and which side it was on: the one judgement of the screens (accum.rs) and of
//! the model features (features.rs). The threshold is the flow rule's (rules.rs; docs/decisions.md 大單門檻), and every
//! print a rule can judge is either large or small.

use market_runtime::volume::Volume;
use serde::{Deserialize, Serialize};

use crate::rules::{reaches, FlowRule, RuleSet};

/// The print alone reached the rule's cutoff.
pub const LARGE_BY_VOLUME: u8 = 1;
/// The attack the print belongs to reached the rule's cutoff in total (e.g. 5 x 80 lots against 100 lots).
pub const LARGE_BY_EPISODE: u8 = 4;
/// Prints remembered per attack for the retroactive mark (an attack longer than this is not a split order).
const EPISODE_MEMBERS_MAX: usize = 256;

/// Best bid/ask with their volumes, from the latest order book at or before a print.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
pub struct BookTop {
    pub ts: i64,
    pub bid: i64,
    pub bid_volume: f64,
    pub ask: i64,
    pub ask_volume: f64,
}

/// One same-side attack: consecutive prints of one side that one split order is made of.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Episode {
    pub id: u64,
    pub side: i8,
    pub last_ts: i64,
    /// The best opposite price the attack has reached (the ask for a buyer's attack).
    pub best_price: Option<i64>,
    pub started_ts: i64,
    /// Once the attack qualifies, every print in it is large -- earlier ones included (one attack is one order).
    pub large: bool,
    /// (minute, durable sequence) of the attack's prints big enough to share its verdict, for the retroactive mark.
    pub members: Vec<(i32, u64)>,
    /// Size of those prints, in the rule's cutoff unit (FlowRule::size): what the attack's total is held to it with.
    pub qualified: f64,
}

/// One print of continuous trading, its side already resolved (`RuleSet::resolve_side`).
#[derive(Debug, Clone, Copy)]
pub struct Print {
    pub price: i64,
    pub volume: Volume,
    pub side: i8,
    pub ts: i64,
    pub minute: i32,
    pub seq: u64,
}

/// What `classify` decided on one print.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Verdict {
    /// None: the print cannot be judged.
    pub large: Option<bool>,
    /// LARGE_BY_VOLUME | LARGE_BY_EPISODE.
    pub reason: u8,
    /// The attack the print belongs to; 0 for none.
    pub episode: u64,
    /// Earlier prints (minute, durable sequence) of the attack this print qualified: they are large too.
    pub retro: Vec<(i32, u64)>,
}

/// Large/small for one print, causal (prints in durable order): large when the print alone reaches the rule's
/// cutoff, OR when the same-side attack it belongs to reaches it in total. No verdict when no rule applies to the
/// instrument, or the rule's cutoff needs a reference price the instrument does not have yet (never a guess).
///
/// Classification is per ATTACK, not per print: when an attack qualifies (a print alone reaches the cutoff or
/// the attack's total does), every member of that attack is large -- the earlier ones are re-marked (returned
/// in `retro` for the caller to apply). Five consecutive 80-lot buys are one 400-lot order, not three
/// small prints and two large.
///
/// `attack` / `next_attack` are the instrument's attack in progress and its next number; `book` its newest book.
pub fn classify(rule: Option<&FlowRule>, reference: Option<i64>, book: Option<&BookTop>, attack: &mut Episode, next_attack: &mut u64,
                print: &Print) -> Verdict {
    let Some((rule, cutoff)) = rule.and_then(|r| Some((r, r.cutoff(reference)?))) else { return Verdict::default() };
    let size = rule.size(print.price, print.volume);
    let mut reason = if reaches(size, cutoff) { LARGE_BY_VOLUME } else { 0 };
    let mut episode_id = 0;
    let mut retro = Vec::new();
    if let (true, Some(limits)) = (print.side != 0, rule.attack) {
        let best_price = match (print.side, book.filter(|b| b.ts <= print.ts)) {
            (1, Some(b)) if b.ask > 0 => Some(b.ask),
            (-1, Some(b)) if b.bid > 0 => Some(b.bid),
            _ => None,
        };
        let gap_ns = limits.episode_gap_ms.max(1) * 1_000_000;
        let ep = attack;
        let retreated = match (ep.best_price, best_price) {
            (Some(prior), Some(now)) => (print.side == 1 && now < prior) || (print.side == -1 && now > prior),
            _ => false,
        };
        let max_ns = limits.episode_max_ms.max(1) * 1_000_000;
        // Prints of one attack can arrive slightly out of exchange-time order (same-second prints, a late
        // callback): anything within the gap of the attack's newest print, in either direction, is still the
        // same attack. Requiring monotonic time cut an attack in two and left one of its prints small.
        let same = ep.id > 0 && ep.side == print.side && (print.ts - ep.last_ts).abs() <= gap_ns && !retreated
            && print.ts.max(ep.last_ts) - ep.started_ts.min(print.ts) <= max_ns && ep.members.len() < EPISODE_MEMBERS_MAX;
        if !same {
            *ep = Episode { id: *next_attack, side: print.side, last_ts: print.ts, best_price, started_ts: print.ts, large: false,
                members: Vec::new(), qualified: 0.0 };
            *next_attack += 1;
        } else if best_price.is_some() {
            // The level the attack has reached: a later best price behind it ends the attack (`retreated`).
            ep.best_price = best_price;
        }
        // Only a print of real size is part of a split large order.
        let member = reaches(size, cutoff * limits.member_min_fraction.clamp(0.0, 1.0));
        if member {
            ep.qualified += size;
        }
        ep.last_ts = ep.last_ts.max(print.ts);
        ep.started_ts = ep.started_ts.min(print.ts);
        episode_id = ep.id;
        // The attack's total against the same cutoff a single print is held to.
        if member && ep.members.len() >= 1 && reaches(ep.qualified, cutoff) {
            reason |= LARGE_BY_EPISODE;
        }
        if reason != 0 && !ep.large {
            // The attack qualifies: its earlier members become large.
            ep.large = true;
            retro = ep.members.clone();
        }
        if !member {
            reason &= LARGE_BY_VOLUME;
        } else {
            if ep.large && reason == 0 {
                reason = LARGE_BY_EPISODE;
            }
            ep.members.push((print.minute, print.seq));
        }
    }
    Verdict { large: Some(reason != 0), reason, episode: episode_id, retro }
}

impl RuleSet {
    /// A print's side (1 outer, -1 inner, 0 unknown) and where it comes from (1 the source, 2 the book in force at the
    /// trade, 0 nowhere).
    pub fn resolve_side(&self, book: Option<&BookTop>, side: i8, price: i64, ts: i64) -> (i8, u8) {
        match side {
            1 => (1, 1),
            -1 | 2 => (-1, 1),
            _ if self.side_inference == "quote_rule" => match book.filter(|b| b.ts <= ts) {
                Some(b) if b.ask > 0 && price >= b.ask => (1, 2),
                Some(b) if b.bid > 0 && price <= b.bid => (-1, 2),
                _ => (0, 0),
            },
            _ => (0, 0),
        }
    }
}

/// What decides which of a stock's prints are large, as an identity: the flow rule it resolves to and how a side is
/// inferred. Large volumes judged under different identities are different quantities and are never put together.
pub fn identity(rules: &RuleSet, source: &str, market: &str, code: &str) -> String {
    let basis = serde_json::json!([rules.flow_rule(source, market, code), rules.side_inference]).to_string();
    market_runtime::sha256::hex(basis.as_bytes())[..16].to_string()
}
