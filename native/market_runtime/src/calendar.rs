//! Trading calendar for Rust A and Rust B (config/trading_sessions.json): which minutes of a WAL partition are trading
//! minutes, which business session each belongs to, and where a session tail after midnight continues.
//! Break minutes inside a session are non-trading (not missing data); two sessions are never bridged.

use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{OnceLock, RwLock};

pub const SESSIONS_JSON: &str = include_str!("../../../config/trading_sessions.json");

/// The US half days this process knows: the NYSE `half` days of the holidays file with OpenD's calendar laid over them
/// (rollover::FollowedUsCalendar). Rust A and Rust B each install theirs from the same files at start and when the
/// provider rewrites OpenD's calendar; until then the built-in holidays file's NYSE half days stand. Process-wide, so
/// every Calendar of the process (the engine's, a materialization's, the bar store's) splits a half day the same way.
static HALF_DAYS: RwLock<Option<BTreeSet<String>>> = RwLock::new(None);

fn built_in_half_days() -> &'static BTreeSet<String> {
    static BUILT_IN: OnceLock<BTreeSet<String>> = OnceLock::new();
    BUILT_IN.get_or_init(|| crate::rollover::TradingCalendar::load_nyse(None)
        .expect("the built-in holidays file validates").half_days().clone())
}

/// The US half days every Calendar of this process reads from now on.
pub fn install_half_days(dates: BTreeSet<String>) {
    *HALF_DAYS.write().unwrap_or_else(|p| p.into_inner()) = Some(dates);
}

/// Whether `date` (YYYY-MM-DD) is a US half day.
pub fn is_half_day(date: &str) -> bool {
    match &*HALF_DAYS.read().unwrap_or_else(|p| p.into_inner()) {
        Some(dates) => dates.contains(date),
        None => built_in_half_days().contains(date),
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SessionSpec {
    pub session: String,
    pub intervals: Vec<(i32, i32)>,
    #[serde(default)]
    pub continues_previous_day: bool,
    #[serde(default)]
    pub calendar_quality: Option<String>,
    /// Minutes outside `intervals` at whose first second the venue stamps a single match or publication (TW stocks'
    /// 14:30 盤後定價): no trading minute, but a span touching one is a trading outage (crate::evidence).
    #[serde(default)]
    pub print_instants: Vec<i32>,
    /// The first minute of the session's closing call auction (TW stocks' 13:25): continuous trading ends before it.
    #[serde(default)]
    pub closing_call_from: Option<i32>,
    /// The session's trading intervals on a half day (`is_half_day`), when they differ from `intervals`.
    #[serde(default)]
    pub half_day_intervals: Option<Vec<(i32, i32)>>,
    /// The session's trading intervals on the last trading day of the contract a partition carries (`CalKey::
    /// last_trading_day`, stated by the provider from its contract table), when they differ from `intervals`.
    #[serde(default)]
    pub last_trading_day_intervals: Option<Vec<(i32, i32)>>,
}

#[derive(Debug, Clone, Deserialize)]
struct File {
    version: String,
    markets: BTreeMap<String, Vec<SessionSpec>>,
    unknown_market: SessionSpec,
    late_allowance_seconds: i64,
}

#[derive(Debug, Clone)]
pub struct Calendar {
    pub version: String,
    pub late_allowance_ns: i64,
    /// Segments per source, then market, built once: is_trading/segment_of run for every print and every minute, so
    /// a lookup borrows the partition's own names (`CalKey`) and allocates nothing.
    markets: BTreeMap<String, BTreeMap<String, MarketSegments>>,
    unknown_segments: Vec<Segment>,
}

#[derive(Debug, Clone, Default)]
struct MarketSegments {
    all: Vec<Segment>,
    /// A market whose partitions each hold ONE business session (shioaji FUT DAY / NIGHT): that session's segments.
    by_session: BTreeMap<String, Vec<Segment>>,
    /// The same on a half day, for a market whose sessions name `half_day_intervals` (futu US): each segment spans its
    /// half-day intervals, so a minute after the early close belongs to the session it trades in.
    half: Option<(Vec<Segment>, BTreeMap<String, Vec<Segment>>)>,
    /// The same on a contract's last trading day, for a market whose sessions name `last_trading_day_intervals`
    /// (shioaji FUT: the expiring month's DAY session closes at 13:30).
    last_day: Option<(Vec<Segment>, BTreeMap<String, Vec<Segment>>)>,
}

/// Which calendar a partition reads, borrowed from its identity (`CalKey::of_partition`): source, market, for a
/// session-partitioned market its session, the partition's trading date (a half day has shorter sessions; None reads a
/// whole day), and whether that date is the last trading day of the contract the partition carries. The names are
/// matched whatever their case.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CalKey<'a> {
    pub source: &'a str,
    pub market: &'a str,
    pub session: Option<&'a str>,
    pub date: Option<&'a str>,
    pub last_trading_day: bool,
}

impl<'a> CalKey<'a> {
    /// The key of the partition source + market + trading date + session: the one place that knows which markets read
    /// only their own session. `last_trading_day` is the caller's to state: whether `date` is the last trading day of
    /// the contract the partition carries (state::Reference::is_last_trading_day), false where no contract is named.
    pub fn of_partition(source: &'a str, market: &'a str, session: &'a str, date: &'a str, last_trading_day: bool) -> Self {
        Self { source, market, session: crate::event::is_session_partitioned(source, market).then_some(session), date: Some(date),
               last_trading_day }
    }
}

/// The entry of `map` named `name`, whatever its case (a handful of entries).
fn named<'m, T>(map: &'m BTreeMap<String, T>, name: &str) -> Option<&'m T> {
    map.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value)
}

/// One business session inside a partition.
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    pub index: usize,
    pub name: String,
    pub start: i32,
    pub end: i32,
    pub intervals: Vec<(i32, i32)>,
    pub continues_previous_day: bool,
    pub known_market: bool,
    pub print_instants: Vec<i32>,
    pub closing_call_from: Option<i32>,
}

impl Segment {
    /// The last minute of continuous trading: the one before the closing call auction, else the last trading minute.
    pub fn last_continuous(&self) -> i32 {
        self.closing_call_from.map_or(self.end, |from| from - 1)
    }
    /// The minute of the session's closing publication: its first print instant after its last trading minute (13:33: TW
    /// stocks' delayed closing match, TW indices' closing index). A later print instant (14:30 盤後定價) is a match of
    /// its own, never the session's close.
    pub fn closing_publication(&self) -> Option<i32> {
        self.print_instants.iter().copied().filter(|instant| *instant > self.end).min()
    }
    /// Whether a print stamped `minute` belongs to the last trading minute: in it, or the closing publication.
    pub fn closes(&self, minute: i32) -> bool {
        minute == self.end || self.closing_publication() == Some(minute)
    }
    /// The last minute at which the session's closing print can be stamped.
    pub fn last_close(&self) -> i32 {
        self.closing_publication().unwrap_or(self.end)
    }
    pub fn is_trading(&self, minute: i32) -> bool {
        self.intervals.iter().any(|(a, b)| minute >= *a && minute <= *b)
    }
    /// Trading minutes of this segment in [from, to], ascending.
    pub fn minutes_between(&self, from: i32, to: i32) -> Vec<i32> {
        let mut out = Vec::new();
        for (a, b) in &self.intervals {
            let lo = (*a).max(from);
            let hi = (*b).min(to);
            if lo <= hi {
                out.extend(lo..=hi);
            }
        }
        out
    }
}

impl Default for Calendar {
    fn default() -> Self {
        Self::from_json(SESSIONS_JSON).expect("bundled trading_sessions.json is valid")
    }
}

impl Calendar {
    /// The calendar of the bundled config/trading_sessions.json, built once per process: for code that needs a
    /// session's hours without holding a Calendar of its own (pre-open, the stock day's open and close).
    pub fn bundled() -> &'static Calendar {
        static BUNDLED: OnceLock<Calendar> = OnceLock::new();
        BUNDLED.get_or_init(Calendar::default)
    }

    /// `source|market`'s session named `session` on a whole day.
    pub fn session(&self, source: &str, market: &str, session: &str) -> Option<&Segment> {
        self.segments(CalKey { source, market, session: None, date: None, last_trading_day: false }).iter().find(|s| s.name == session)
    }

    /// The first trading minute of `source|market`'s session named `session` on a whole day.
    pub fn session_open(&self, source: &str, market: &str, session: &str) -> Option<i32> {
        self.session(source, market, session).map(|s| s.start)
    }

    /// The last trading minute of `source|market`'s session named `session` on a whole day.
    pub fn session_close(&self, source: &str, market: &str, session: &str) -> Option<i32> {
        self.session(source, market, session).map(|s| s.end)
    }

    pub fn from_json(text: &str) -> Result<Self, String> {
        let file: File = serde_json::from_str(text).map_err(|e| format!("trading sessions: {e}"))?;
        let mut markets: BTreeMap<String, BTreeMap<String, MarketSegments>> = BTreeMap::new();
        for (key, specs) in &file.markets {
            let (source, market) = key.split_once('|').ok_or_else(|| format!("trading sessions: market key {key:?} is not source|MARKET"))?;
            let (all, by_session) = Self::build_market(specs);
            let shortened = |pick: fn(&SessionSpec) -> &Option<Vec<(i32, i32)>>| specs.iter().any(|s| pick(s).is_some()).then(|| {
                let specs: Vec<SessionSpec> = specs.iter().cloned().map(|mut s| {
                    if let Some(intervals) = pick(&s).clone() {
                        s.intervals = intervals;
                    }
                    s
                }).collect();
                Self::build_market(&specs)
            });
            let half = shortened(|s| &s.half_day_intervals);
            let last_day = shortened(|s| &s.last_trading_day_intervals);
            markets.entry(source.to_lowercase()).or_default()
                .insert(market.to_uppercase(), MarketSegments { all, by_session, half, last_day });
        }
        let unknown_segments = Self::build(vec![file.unknown_market.clone()], false);
        Ok(Self { version: file.version, late_allowance_ns: file.late_allowance_seconds * 1_000_000_000,
            markets, unknown_segments })
    }

    /// A market's segments, and per session for a market with several: a partition that holds ONE business session
    /// (shioaji FUT DAY / NIGHT) reads only that session's minutes. Without this a NIGHT partition's clock finalized the
    /// DAY session's minutes into it as no-trade.
    fn build_market(specs: &[SessionSpec]) -> (Vec<Segment>, BTreeMap<String, Vec<Segment>>) {
        let mut by_session = BTreeMap::new();
        let names: BTreeSet<&str> = specs.iter().map(|s| s.session.as_str()).collect();
        if names.len() > 1 {
            for name in names {
                let own: Vec<SessionSpec> = specs.iter().filter(|s| s.session == name).cloned().collect();
                by_session.insert(name.to_uppercase(), Self::build(own, true));
            }
        }
        (Self::build(specs.to_vec(), true), by_session)
    }

    fn build(specs: Vec<SessionSpec>, known: bool) -> Vec<Segment> {
        specs
            .into_iter()
            .enumerate()
            .map(|(index, s)| Segment {
                index,
                start: s.intervals.iter().map(|i| i.0).min().unwrap_or(0),
                end: s.intervals.iter().map(|i| i.1).max().unwrap_or(1439),
                name: s.session,
                intervals: s.intervals,
                continues_previous_day: s.continues_previous_day,
                known_market: known,
                print_instants: s.print_instants,
                closing_call_from: s.closing_call_from,
            })
            .collect()
    }

    /// The segments a partition reads: its market's, or for a session-partitioned market its own session's, on its
    /// date -- a half day's (`is_half_day`) where the market has shorter sessions then. A market (or session) the
    /// calendar does not name reads the unknown-market session. Nothing is allocated, and a market without half days
    /// never looks the date up.
    pub fn segments(&self, key: CalKey<'_>) -> &[Segment] {
        let half = key.date.is_some_and(|date| self.has_half_days(key) && is_half_day(date));
        self.segments_on(key, half)
    }

    /// The segments a partition reads on a whole day or, when `half_day`, on a half day (a caller that knows which
    /// day it serves without a partition date: the US session phase, us_session.rs).
    pub fn segments_on(&self, key: CalKey<'_>, half_day: bool) -> &[Segment] {
        let Some(market) = self.market(key) else { return &self.unknown_segments };
        let (all, by_session) = match (&market.last_day, &market.half) {
            (Some((all, by_session)), _) if key.last_trading_day => (all, by_session),
            (_, Some((all, by_session))) if half_day => (all, by_session),
            _ => (&market.all, &market.by_session),
        };
        match key.session {
            None => all,
            Some(session) => named(by_session, session).map_or(&self.unknown_segments, Vec::as_slice),
        }
    }

    fn market(&self, key: CalKey<'_>) -> Option<&MarketSegments> {
        named(&self.markets, key.source).and_then(|markets| named(markets, key.market))
    }

    fn has_half_days(&self, key: CalKey<'_>) -> bool {
        self.market(key).is_some_and(|m| m.half.is_some())
    }

    /// The business session a minute belongs to (a break minute belongs to its session but is not trading).
    pub fn segment_of(&self, key: CalKey<'_>, minute: i32) -> Option<&Segment> {
        self.segments(key).iter().find(|s| minute >= s.start && minute <= s.end)
    }

    pub fn is_trading(&self, key: CalKey<'_>, minute: i32) -> bool {
        self.segment_of(key, minute).is_some_and(|s| s.is_trading(minute))
    }

    /// The minute bar a print or quote stamped `minute` belongs to: a trading minute is its own; a session's closing
    /// publication (Segment::closing_publication) closes the session's last trading minute; anything else has no bar
    /// (None).
    pub fn bar_minute(&self, key: CalKey<'_>, minute: i32) -> Option<i32> {
        if self.is_trading(key, minute) {
            return Some(minute);
        }
        self.segments(key).iter().find(|s| s.closing_publication() == Some(minute)).map(|s| s.end)
    }

    /// The segment of the previous calendar partition that a `continues_previous_day` segment joins.
    pub fn previous_day_segment(&self, key: CalKey<'_>, segment: &Segment) -> Option<&Segment> {
        if !segment.continues_previous_day {
            return None;
        }
        self.segments(key).iter().rev().find(|s| s.name == segment.name && !s.continues_previous_day)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sessions_open_and_close_are_its_first_and_last_trading_minutes() {
        let c = Calendar::bundled();
        assert_eq!((c.session_open("shioaji", "STK", "DAY"), c.session_close("shioaji", "STK", "DAY")), (Some(540), Some(810)));
        assert_eq!((c.session_open("shioaji", "FUT", "DAY"), c.session_open("shioaji", "FUT", "NIGHT")), (Some(525), Some(900)));
        assert_eq!(c.session_open("shioaji", "STK", "NIGHT"), None);
    }

    #[test]
    fn us_overnight_session_trades_and_its_after_midnight_tail_continues_the_previous_date() {
        // Without OVERNIGHT, 20:00-03:59 New York are not trading minutes, so B keeps no minute and
        // 個股走勢 stays empty all night.
        let c = Calendar::default();
        let us = CalKey { source: "futu", market: "US", session: None, date: None, last_trading_day: false };
        assert!(c.is_trading(us, 40), "00:40 overnight");
        assert!(c.is_trading(us, 1320), "22:00 overnight");
        assert!(c.is_trading(us, 300) && c.is_trading(us, 600) && c.is_trading(us, 1000));
        let tail = c.segment_of(us, 40).unwrap();
        let head = c.segment_of(us, 1320).unwrap();
        assert_eq!((tail.name.as_str(), head.name.as_str()), ("OVERNIGHT", "OVERNIGHT"));
        assert!(tail.continues_previous_day && !head.continues_previous_day);
        assert_eq!(c.previous_day_segment(us, tail).unwrap().start, 1200, "the tail joins the previous date's 20:00 session");
        assert_eq!(c.segment_of(us, 600).unwrap().name, "REGULAR");
    }

    #[test]
    fn taiwan_stocks_trade_0900_to_1330_and_futures_night_crosses_midnight() {
        let c = Calendar::default();
        let stk = CalKey { source: "shioaji", market: "STK", session: None, date: None, last_trading_day: false };
        let night_key = CalKey { source: "shioaji", market: "FUT", session: Some("NIGHT"), date: None, last_trading_day: false };
        let day_key = CalKey { session: Some("DAY"), ..night_key };
        assert!(c.is_trading(stk, 540));
        assert!(c.is_trading(stk, 810), "13:30 closing print is a trading minute");
        assert!(!c.is_trading(stk, 811));
        assert!(!c.is_trading(stk, 539));
        // FUT is partitioned per business session: a NIGHT partition's minutes run 900..1740 (00:00 = 1440).
        let night = c.segment_of(night_key, 1440 + 120).unwrap();
        assert_eq!((night.name.as_str(), night.start, night.end), ("NIGHT", 900, 1740));
        assert!(!night.continues_previous_day, "nothing is joined across partitions any more");
        assert!(c.segment_of(night_key, 400).is_none(), "05:01-08:44 is not a session");
        assert_eq!(c.segment_of(day_key, 600).unwrap().name, "DAY");
    }

    /// 2026-11-27 (a half day of the built-in holidays file): the regular session closes at 13:00 and the after-hours
    /// one runs 13:00-17:00, so a 13:20 print is after-hours and 17:00-19:59 is no session; the day before is whole.
    #[test]
    fn a_us_half_day_partition_reads_the_shortened_sessions() {
        let c = Calendar::default();
        let on = |date| CalKey { source: "futu", market: "US", session: None, date: Some(date), last_trading_day: false };
        let (half, whole) = (on("2026-11-27"), on("2026-11-26"));
        assert_eq!(c.segment_of(half, 800).unwrap().name, "POST", "13:20 of the half day is after-hours");
        assert_eq!(c.segment_of(whole, 800).unwrap().name, "REGULAR");
        assert_eq!((c.segment_of(half, 779).unwrap().name.as_str(), c.segment_of(half, 780).unwrap().start), ("REGULAR", 780));
        assert!(c.segment_of(half, 1100).is_none() && !c.is_trading(half, 1100), "18:20: no session after the 17:00 close");
        assert!(c.is_trading(whole, 1100));
        assert!(c.is_trading(half, 1250), "the overnight session is not shortened");
        assert_eq!(c.segments_on(on("2026-11-26"), true), c.segments(half), "segments_on names the day without a date");
        // A market without half-day sessions reads the same segments on that date.
        let stk = |date| CalKey { source: "shioaji", market: "STK", session: None, date, last_trading_day: false };
        assert_eq!(c.segments(stk(Some("2026-11-27"))), c.segments(stk(None)));
    }

    /// 2026-12-16, TXFL6's last trading day: the expiring month's DAY session ends with 13:30 (810), so 13:31-13:45 are
    /// no trading minutes of its partition (B finalized them as no-trade and the trend ran flat to 13:45); the same
    /// date read for another month's contract, and the NIGHT session, keep their whole hours.
    #[test]
    fn a_contracts_last_trading_day_closes_its_day_session_at_1330() {
        let c = Calendar::default();
        let day = |last_trading_day| CalKey { source: "shioaji", market: "FUT", session: Some("DAY"), date: Some("2026-12-16"), last_trading_day };
        let (last, whole) = (day(true), day(false));
        assert!(c.is_trading(last, 810) && !c.is_trading(last, 811) && !c.is_trading(last, 825));
        assert_eq!(c.segment_of(last, 525).unwrap().end, 810);
        assert!(c.segment_of(last, 811).is_none(), "13:31 is no session of the expiring month");
        assert!(c.is_trading(whole, 825));
        let night = CalKey { session: Some("NIGHT"), ..last };
        assert!(c.is_trading(night, 1740), "the night before the last trading day trades whole");
        let stk = CalKey { source: "shioaji", market: "STK", session: None, date: Some("2026-12-16"), last_trading_day: true };
        assert_eq!(c.segments(stk), c.segments(CalKey { last_trading_day: false, ..stk }), "a market without such hours ignores it");
    }

    #[test]
    fn a_partitions_key_names_its_session_only_where_partitions_are_per_session_and_any_case_reads_the_same() {
        let c = Calendar::default();
        let day = CalKey::of_partition("shioaji", "FUT", "DAY", "2026-12-16", false);
        assert_eq!((day.session, day.date, day.last_trading_day), (Some("DAY"), Some("2026-12-16"), false));
        assert_eq!(CalKey::of_partition("shioaji", "STK", "DAY", "2026-12-16", false).session, None);
        assert_eq!(c.segments(CalKey::of_partition("Shioaji", "fut", "day", "2026-12-16", true)),
                   c.segments(CalKey { last_trading_day: true, ..day }), "a contract's last day, however the names are written");
        assert_eq!(c.segments(CalKey::of_partition("FUTU", "us", "full", "2026-11-27", false)),
                   c.segments(CalKey { source: "futu", market: "US", session: None, date: Some("2026-11-27"), last_trading_day: false }));
        assert!(!c.segments(CalKey { session: Some("FULL"), ..day })[0].known_market, "a session the market does not have");
    }

    #[test]
    fn a_lunch_break_is_inside_the_session_but_not_trading() {
        let c = Calendar::default();
        let s = c.segment_of(CalKey { source: "futu", market: "HK", session: None, date: None, last_trading_day: false }, 750).unwrap();
        assert_eq!(s.name, "DAY");
        assert!(!s.is_trading(750));
        assert_eq!(s.minutes_between(715, 782), vec![715, 716, 717, 718, 719, 780, 781, 782]);
        assert!(!c.segments(CalKey { source: "nope", market: "XX", session: None, date: None, last_trading_day: false })[0].known_market);
    }
}
