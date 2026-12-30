//! The K-bar store: 技術分析's history, one JSON file per product (`<kbars>/source=../market=../<CODE>.json`).
//!
//! A date holds its intraday bars already folded to every timeframe 技術分析 shows it at (1 minute and the fixed K of
//! config/system_contract.json: 3/5/15/30/60), each cut on that date's own sessions by the calendar Rust A keeps (a US
//! half day's are shorter). This is the one place a stored day becomes N-minute bars: the readers (history_api, the
//! renderer) show the bars of a timeframe as they are. A date is written at 1 minute by the close-of-day
//! materialization, from the same fold as the day's live bars (call auctions included), and as it ages its finer
//! timeframes are dropped along the chain of `kbar_retention_months` (1 -> 5 -> 15 -> 30 -> 60); past the last one its
//! intraday bars are gone. The aging runs in the close-of-day materialization, over every file. Every tier is a multiple
//! of the one before, so what a date keeps is what a fold of its minutes would show. 3 minutes is no tier: it is not a
//! multiple of 5, so it lasts as long as the 1-minute bars do.
//!
//! The daily bar is kept apart from the intraday bars and never removed: it is the session's own OHLCV, which also counts
//! the volume the exchange's total proves traded at an unknown minute, so it cannot be summed back from minutes.
//!
//! One writer at a time, whichever process: every write and compaction holds the OS lock on `<kbars>/.store.lock`.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use market_runtime::calendar::{CalKey, Calendar, Segment};
use market_runtime::config_store::{read_active_revision, RevisionRead};
use market_runtime::contract::{fixed_kbar_minutes, kbar_retention_months};
use market_runtime::event::{days_from_civil, market_local_minute, parse_calendar_date};
use market_runtime::fsutil::atomic_write;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::accum::{money, Instrument, Minute};

const SCHEMA: &str = "kbar-code-v2";
const LOCK_FILE: &str = ".store.lock";
const RETENTION_DOMAIN: &str = "kbar_retention";

/// `[start minute, open, high, low, close, volume]`. No price: only odd lots traded, the volume still belongs to its bar.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Row(pub i32, pub Option<f64>, pub Option<f64>, pub Option<f64>, pub Option<f64>, pub f64);

/// The bars one date holds: timeframe (minutes) -> its bars, for every timeframe the date can still show.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DayBars {
    pub frames: BTreeMap<i32, Vec<Row>>,
}

impl DayBars {
    /// A date's minutes (`[start minute, ...]`) as the bars of every shown timeframe, folded on the date's own
    /// trading-minute timelines (`timelines`).
    fn of(minutes: &[Row], lines: &[Vec<i32>]) -> Self {
        Self { frames: shown_timeframes().map(|k| (k, fold(minutes, k, lines))).collect() }
    }

    /// The finest timeframe the date still holds (the tests read it; the store itself walks `frames`).
    #[cfg(test)]
    pub fn finest(&self) -> Option<i32> {
        self.frames.keys().next().copied()
    }

    /// Only what a date kept at `target` minutes shows: the timeframes of `target` and coarser that are multiples of it.
    /// True when something was dropped.
    fn age_to(&mut self, target: i32) -> bool {
        let before = self.frames.len();
        self.frames.retain(|k, _| *k >= target && k % target == 0);
        self.frames.len() != before
    }
}

/// The timeframes 技術分析 shows intraday: 1 minute and the fixed K (config/system_contract.json `fixed_kbar_minutes`,
/// the periods of the live day's `fixed_k`).
fn shown_timeframes() -> impl Iterator<Item = i32> {
    std::iter::once(1).chain(fixed_kbar_minutes().iter().copied())
}

/// One session of a product: its daily bars and intraday bars.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SessionDoc {
    /// date -> `[open, high, low, close, volume]`.
    pub daily: BTreeMap<String, [f64; 5]>,
    pub intraday: BTreeMap<String, DayBars>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CodeDoc {
    pub schema: String,
    pub source: String,
    pub market: String,
    pub code: String,
    pub sessions: BTreeMap<String, SessionDoc>,
}

/// What one session of one product adds to its file.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionDay {
    pub daily: Option<[f64; 5]>,
    pub minutes: Vec<Row>,
}

/// One date a broker download brings, as the import file's `days`: its 1-minute rows, and the broker's own daily bar
/// where it has one (Futu). Without it the daily bar is folded from the minutes (`daily_of`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportedDay {
    pub date: String,
    pub minutes: Vec<Row>,
    #[serde(default)]
    pub daily: Option<[f64; 5]>,
}

/// The import file (`--import-kbars --input`): one product's downloaded dates.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ImportFile {
    pub source: String,
    pub market: String,
    pub session: String,
    pub code: String,
    pub days: Vec<ImportedDay>,
}

/// The session that identifies a publish.
pub struct SessionId<'a> {
    pub source: &'a str,
    pub market: &'a str,
    pub session: &'a str,
    pub trading_date: &'a str,
}

/// One session's daily bar in price units: the open, high and low of the minutes that traded (`Minute::traded`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DailyBar {
    pub open: i64,
    pub high: i64,
    pub low: i64,
    pub close: i64,
    pub volume: f64,
}

/// The daily bar of the session's business part. The one rule for a day's open/high/low: the K-bar file and the
/// historical summary read it. A US day (a partition with a regular session) is the day's last complete quote: the
/// official open and close settle minutes after 16:00 and the prints do not cover every exchange, so no minute fold can
/// reach them. Every other partition, and a US day that never got a complete quote, folds its one business session.
pub fn daily_bar(inst: &Instrument, cal: &Calendar) -> Option<DailyBar> {
    let segments = cal.segments(inst.cal_key());
    let regular = segments.iter().find(|s| s.name == "REGULAR");
    if let (Some(_), Some(q)) = (regular, inst.price.day_quote) {
        return Some(DailyBar { open: q.open, high: q.high, low: q.low, close: q.close, volume: q.volume });
    }
    let segment = regular.or_else(|| segments.first())?;
    let records: Vec<&Minute> = inst.minutes.range(segment.start..=segment.end).map(|(_, r)| &**r).collect();
    let bars: Vec<&&Minute> = records.iter().filter(|r| r.traded()).collect();
    let open = bars.first().and_then(|r| r.open)?;
    let high = bars.iter().filter_map(|r| r.high).max()?;
    let low = bars.iter().filter_map(|r| r.low).min()?;
    let close = inst.price.last_price.filter(|(_, _, minute)| *minute >= segment.start && *minute <= segment.end).map(|(price, _, _)| price)
        .or_else(|| bars.last().and_then(|r| r.close))?;
    let volume = records.iter().filter_map(|r| r.volume).sum::<f64>() + records.iter().map(|r| r.unattributed_volume).sum::<f64>();
    Some(DailyBar { open, high, low, close, volume })
}

/// The session's minutes and daily bar from the closing state of the fold that makes the live bars.
pub fn session_day(inst: &Instrument, cal: &Calendar) -> SessionDay {
    let segments = cal.segments(inst.cal_key());
    let mut minutes = Vec::new();
    for segment in segments {
        for minute in segment.minutes_between(segment.start, segment.end) {
            let Some(record) = inst.minutes.get(&minute) else { continue };
            let volume = record.volume.unwrap_or(0.0);
            if record.traded() {
                minutes.push(Row(minute, record.open.map(money), record.high.map(money), record.low.map(money), record.close.map(money), volume));
            } else if volume > 0.0 {
                minutes.push(Row(minute, None, None, None, None, volume));
            }
        }
    }
    let daily = daily_bar(inst, cal).map(|d| [money(d.open), money(d.high), money(d.low), money(d.close), d.volume]);
    SessionDay { daily, minutes }
}

/// `date` minus `months` calendar months; a day the earlier month lacks becomes its last.
fn months_before(date: &str, months: i64) -> Option<String> {
    let (year, month, day) = parse_calendar_date(date)?;
    let index = year * 12 + (month - 1) - months;
    let (y, m) = (index.div_euclid(12), index.rem_euclid(12) + 1);
    let (next_y, next_m) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let length = days_from_civil(next_y, next_m, 1) - days_from_civil(y, m, 1);
    Some(format!("{y:04}-{m:02}-{:02}", day.min(length)))
}

/// The local (Taipei) calendar date, the clock retention ages against.
fn today() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as i64).unwrap_or(0);
    market_local_minute("STK", now).map(|(date, _)| date).unwrap_or_default()
}

/// The timeframe a date of this age is kept at, None when past every tier. `tiers` go finest first.
fn tier_of(date: &str, today: &str, tiers: &[(i32, i64)]) -> Option<i32> {
    tiers.iter().find(|(_, months)| months_before(today, *months).is_some_and(|cutoff| date >= cutoff.as_str())).map(|(timeframe, _)| *timeframe)
}

/// The segments of the session on `date` (a US half day's are shorter). A bar is counted from its segment's first
/// minute, which a contract's early last-day close does not move.
fn segments_on<'c>(cal: &'c Calendar, source: &str, market: &str, session: &str, date: &str) -> &'c [Segment] {
    cal.segments(CalKey::of_partition(source, market, session, date, false))
}

/// One trading-minute timeline per segment of the session on `date`, ascending.
fn timelines(cal: &Calendar, source: &str, market: &str, session: &str, date: &str) -> Vec<Vec<i32>> {
    segments_on(cal, source, market, session, date).iter().map(|segment| segment.minutes_between(segment.start, segment.end)).collect()
}

/// The first minute of the `k`-minute bar holding `minute`: bars are counted in trading minutes from the segment's first.
fn bucket_start(minute: i32, k: i32, lines: &[Vec<i32>]) -> i32 {
    lines.iter().find_map(|line| line.binary_search(&minute).ok().map(|at| line[at / k as usize * k as usize])).unwrap_or(minute)
}

/// One row added to the bar it falls in: first open, highest high, lowest low, last close of the rows with a price,
/// every row's volume. Rows come in minute order.
fn merge(bar: &mut Row, row: &Row) {
    bar.5 += row.5;
    if row.4.is_some() {
        bar.1 = bar.1.or(row.1);
        bar.2 = [bar.2, row.2].into_iter().flatten().reduce(f64::max);
        bar.3 = [bar.3, row.3].into_iter().flatten().reduce(f64::min);
        bar.4 = row.4;
    }
}

/// Rows folded to `k` minutes (`merge`).
fn fold(rows: &[Row], k: i32, lines: &[Vec<i32>]) -> Vec<Row> {
    let mut bars: BTreeMap<i32, Row> = BTreeMap::new();
    for row in rows {
        let start = bucket_start(row.0, k, lines);
        merge(bars.entry(start).or_insert(Row(start, None, None, None, None, 0.0)), row);
    }
    bars.into_values().collect()
}

/// A day's daily bar `[open, high, low, close, volume]` from its minute rows (`merge`); None when no row has a price.
/// A partition with a regular session (a US day) counts only that session's minutes, as `daily_bar` does.
fn daily_of(rows: &[Row], segments: &[Segment]) -> Option<[f64; 5]> {
    let regular = segments.iter().find(|s| s.name == "REGULAR");
    let mut sorted: Vec<&Row> = rows.iter().filter(|row| regular.is_none_or(|s| s.is_trading(row.0))).collect();
    sorted.sort_by_key(|row| row.0);
    let mut bar = Row(0, None, None, None, None, 0.0);
    for row in sorted {
        merge(&mut bar, row);
    }
    Some([bar.1?, bar.2?, bar.3?, bar.4?, bar.5])
}

/// Every date down to the timeframes its age keeps (`DayBars::age_to`). True when something changed.
fn compact(session: &mut SessionDoc, tiers: &[(i32, i64)], today: &str) -> bool {
    let before = session.intraday.len();
    let mut aged = false;
    session.intraday.retain(|date, day| {
        let Some(target) = tier_of(date, today, tiers) else { return false };
        aged |= day.age_to(target);
        true
    });
    aged || session.intraday.len() != before
}

/// The active retention, finest timeframe first. A revision that does not match the contract's tiers is unusable.
fn parse_retention(values: &Value) -> Result<Vec<(i32, i64)>, String> {
    let months = values.get("months").and_then(Value::as_object).ok_or("months is missing")?;
    let tiers: Vec<(i32, i64)> = kbar_retention_months().iter().map(|(timeframe, _)| {
        months.get(&timeframe.to_string()).and_then(Value::as_i64).filter(|n| (1..=120).contains(n))
            .map(|n| (*timeframe, n)).ok_or_else(|| format!("months[{timeframe}] is not 1..120"))
    }).collect::<Result<_, _>>()?;
    if months.len() != tiers.len() {
        return Err("months holds a timeframe that is no tier".into());
    }
    if tiers.windows(2).any(|pair| pair[0].1 > pair[1].1) {
        return Err("a coarser timeframe is kept for less time than a finer one".into());
    }
    Ok(tiers)
}

pub struct Store {
    root: PathBuf,
    config_root: Option<PathBuf>,
}

impl Store {
    pub fn new(root: PathBuf, config_root: Option<PathBuf>) -> Self {
        Self { root, config_root }
    }

    /// A code's file; Err when a part of the identity is no path component (replay::component_ok).
    fn path(&self, source: &str, market: &str, code: &str) -> Result<PathBuf, String> {
        if let Some((name, value)) = [("source", source), ("market", market), ("code", code)].into_iter()
            .find(|(_, value)| !market_runtime::replay::component_ok(value)) {
            return Err(format!("{name} {value:?} is no file name"));
        }
        Ok(self.root.join(format!("source={source}")).join(format!("market={market}")).join(format!("{code}.json")))
    }

    fn lock(&self) -> Result<File, String> {
        market_runtime::fsutil::lock_file(&self.root, LOCK_FILE).map_err(|e| format!("K-bar store lock: {e}"))
    }

    fn retention(&self) -> Result<Vec<(i32, i64)>, String> {
        match self.config_root.as_deref().map(|root| read_active_revision(root, RETENTION_DOMAIN)) {
            None | Some(RevisionRead::Absent) => Ok(kbar_retention_months().to_vec()),
            Some(RevisionRead::Active(doc)) => parse_retention(doc.get("values").unwrap_or(&Value::Null)),
            Some(RevisionRead::Unusable(reason)) => Err(reason),
        }
    }

    /// An existing file that cannot be read is an error, never a fresh start: writing over it would erase the permanent
    /// daily bars.
    fn read(path: &Path) -> Result<Option<CodeDoc>, String> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("reading {}: {e}", path.display())),
        };
        let doc: CodeDoc = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        if doc.schema != SCHEMA {
            return Err(format!("{}: schema {}", path.display(), doc.schema));
        }
        Ok(Some(doc))
    }

    fn write(path: &Path, doc: &CodeDoc) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        atomic_write(path, &serde_json::to_vec(doc).map_err(|e| e.to_string())?).map_err(|e| format!("write {}: {e}", path.display()))
    }

    /// One session's products into their files, at every shown timeframe from 1 minute. A date already held is replaced
    /// (a refold). Err: the job fails and is retried.
    pub fn publish(&self, id: &SessionId<'_>, days: &[(String, SessionDay)]) -> Result<usize, String> {
        let _lock = self.lock()?;
        let (source, market, session_name) = (id.source.to_lowercase(), id.market.to_uppercase(), id.session.to_uppercase());
        let lines = timelines(Calendar::bundled(), &source, &market, &session_name, id.trading_date);
        let mut written = 0;
        for (code, day) in days {
            if day.daily.is_none() && day.minutes.is_empty() {
                continue;
            }
            let path = self.path(&source, &market, code)?;
            let mut doc = Self::read(&path)?.unwrap_or_else(|| CodeDoc { schema: SCHEMA.into(), source: source.clone(), market: market.clone(), code: code.clone(), sessions: BTreeMap::new() });
            let session = doc.sessions.entry(session_name.clone()).or_default();
            if let Some(daily) = day.daily {
                session.daily.insert(id.trading_date.to_owned(), daily);
            }
            if day.minutes.is_empty() {
                session.intraday.remove(id.trading_date);
            } else {
                session.intraday.insert(id.trading_date.to_owned(), DayBars::of(&day.minutes, &lines));
            }
            Self::write(&path, &doc)?;
            written += 1;
        }
        Ok(written)
    }

    /// A broker download into the product's file: each date at the timeframes the active retention still keeps at its
    /// age (`tier_of`: what the aging would have left of it), its daily bar always; past every tier only the daily bar.
    /// What this store holds of a date stays as it is (it is built from the exchange's own prints); the part it lacks,
    /// the daily bar or the intraday bars, is filled in.
    pub fn import(&self, file: &ImportFile) -> Result<Value, String> {
        self.import_at(file, &today())
    }

    fn import_at(&self, file: &ImportFile, today: &str) -> Result<Value, String> {
        let _lock = self.lock()?;
        let tiers = self.retention().map_err(|reason| format!("{RETENTION_DOMAIN}: {reason}"))?;
        let (source, market, session_name) = (file.source.to_lowercase(), file.market.to_uppercase(), file.session.to_uppercase());
        let cal = Calendar::bundled();
        let path = self.path(&source, &market, &file.code)?;
        let mut doc = Self::read(&path)?.unwrap_or_else(|| CodeDoc { schema: SCHEMA.into(), source: source.clone(), market: market.clone(), code: file.code.clone(), sessions: BTreeMap::new() });
        let session = doc.sessions.entry(session_name.clone()).or_default();
        let (mut imported, mut held) = (0, 0);
        for day in &file.days {
            let mut filled = false;
            if !session.daily.contains_key(&day.date) {
                if let Some(daily) = day.daily.or_else(|| daily_of(&day.minutes, segments_on(cal, &source, &market, &session_name, &day.date))) {
                    session.daily.insert(day.date.clone(), daily);
                    filled = true;
                }
            }
            if !day.minutes.is_empty() && !session.intraday.contains_key(&day.date) {
                if let Some(timeframe) = tier_of(&day.date, today, &tiers) {
                    let mut bars = DayBars::of(&day.minutes, &timelines(cal, &source, &market, &session_name, &day.date));
                    bars.age_to(timeframe);
                    session.intraday.insert(day.date.clone(), bars);
                    filled = true;
                }
            }
            if filled { imported += 1 } else { held += 1 }
        }
        if imported > 0 {
            Self::write(&path, &doc)?;
        }
        Ok(json!({"ok": true, "imported": imported, "held": held}))
    }

    /// Every file aged to the active retention: the close-of-day materialization runs it. Err: the retention cannot be
    /// read, nothing is touched. A file that cannot be read is reported and the rest are still aged.
    pub fn compact_all(&self) -> Result<usize, String> {
        self.compact_all_at(&today())
    }

    fn compact_all_at(&self, today: &str) -> Result<usize, String> {
        let _lock = self.lock()?;
        let tiers = self.retention().map_err(|reason| format!("{RETENTION_DOMAIN}: {reason}"))?;
        let mut files = Vec::new();
        for source in children(&self.root).into_iter().filter(|p| name_of(p).starts_with("source=")) {
            for market in children(&source).into_iter().filter(|p| name_of(p).starts_with("market=")) {
                files.extend(children(&market).into_iter().filter(|p| name_of(p).ends_with(".json")));
            }
        }
        let mut changed = 0;
        for path in files {
            match Self::read(&path) {
                Ok(Some(mut doc)) => {
                    let mut any = false;
                    for session in doc.sessions.values_mut() {
                        any |= compact(session, &tiers, today);
                    }
                    if any {
                        Self::write(&path, &doc)?;
                        changed += 1;
                    }
                }
                Ok(None) => {} // not an error: the file was listed a moment ago and nothing else removes one under this lock
                Err(reason) => eprintln!("[kbar_store] {reason}; this file is left as it is"),
            }
        }
        Ok(changed)
    }
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The entries of `dir`; one that cannot be listed is logged and its files are not aged this time.
fn children(dir: &Path) -> Vec<PathBuf> {
    market_runtime::fsutil::list_dir(dir).unwrap_or_else(|e| {
        eprintln!("[kbar_store] listing {}: {e}; its files are left as they are", dir.display());
        Vec::new()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accum::InstrumentId;
    use crate::engine::Engine;
    use crate::rules::RuleSet;
    use market_runtime::event::MarketEvent;

    const TIERS: [(i32, i64); 5] = [(1, 3), (5, 5), (15, 7), (30, 9), (60, 11)];

    fn us_quote(seq: u64, ts: i64, minute: i32, [open, high, low, current]: [i64; 4], total_volume: f64) -> MarketEvent {
        serde_json::from_value(json!({
            "schema_version": 2, "durable_sequence": seq, "symbol": "futu:US:US.MU", "provider": "futu",
            "market": "US", "code": "US.MU", "session": "FULL", "trading_date": "2026-11-09",
            "generation": 1, "sequence": seq, "exchange_ts_ns": ts,
            "payload": {"kind": "quote", "current": current, "open": open, "high": high, "low": low, "total_volume": total_volume,
                        "total_amount": 0.0, "status": "live", "minute": minute, "average": 0, "volume": 0.0, "amount": 0.0}
        })).unwrap()
    }

    fn us_trade(seq: u64, ts: i64, minute: i32, price: i64, volume: f64) -> MarketEvent {
        serde_json::from_value(json!({
            "schema_version": 2, "durable_sequence": seq, "symbol": "futu:US:US.MU", "provider": "futu",
            "market": "US", "code": "US.MU", "session": "FULL", "trading_date": "2026-11-09",
            "generation": 1, "sequence": seq, "exchange_ts_ns": ts,
            "payload": {"kind": "trade", "price": price, "volume": volume, "total_volume": 0.0, "side": 1, "trade_id": format!("t{seq}"), "minute": minute,
                        "open": 0, "high": 0, "low": 0, "average": 0, "total_amount": 0.0, "amount": 0.0, "auction": false}
        })).unwrap()
    }

    /// MU 2026-11-09: the prints stop at 733.69 and 17.8M shares, the last quote says 733.15 and 32.2M. A US day's bar is
    /// that last quote, and among quotes stamped with one time (they all stop at 16:00) the one that came last.
    #[test]
    fn a_us_days_bar_is_its_last_complete_quote() {
        let events = [
            us_quote(1, 100, 570, [7_035_900, 0, 0, 7_036_650], 1_885_603.0),
            us_trade(2, 200, 959, 7_336_900, 17_821_080.0),
            us_quote(3, 300, 959, [7_030_000, 7_447_400, 6_896_500, 7_336_900], 27_044_825.0),
            us_quote(4, 400, 960, [7_030_000, 7_447_400, 6_896_500, 7_337_000], 30_000_000.0),
            us_quote(5, 400, 960, [7_031_800, 7_447_400, 6_896_500, 7_331_500], 32_172_103.0),
            us_quote(6, 350, 960, [1, 1, 1, 1], 1.0), // arrives late with an older exchange time
        ];
        let day = day_of(&folded(&events), &events);
        assert_eq!(day.daily, Some([money(7_031_800), money(7_447_400), money(6_896_500), money(7_331_500), 32_172_103.0]));
    }

    /// The first quotes of a session report no high or low yet: they are not a day's figures, the prints stay its bar.
    #[test]
    fn a_us_day_without_a_complete_quote_folds_its_regular_minutes() {
        let events = [us_quote(1, 100, 570, [7_035_900, 0, 0, 7_036_650], 1_885_603.0), us_trade(2, 200, 600, 7_100_000, 10.0)];
        let day = day_of(&folded(&events), &events);
        assert_eq!(day.daily.map(|d| (d[3], d[4])), Some((money(7_100_000), 10.0)));
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("b-kbar-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn event(seq: u64, price: i64, volume: f64, minute: i32, auction: bool) -> MarketEvent {
        serde_json::from_value(json!({
            "schema_version": 2, "durable_sequence": seq, "symbol": "shioaji:STK:2330", "provider": "shioaji",
            "market": "STK", "code": "2330", "session": "DAY", "trading_date": "2026-10-27",
            "generation": 1, "sequence": seq, "exchange_ts_ns": seq as i64,
            "payload": {"kind": "trade", "price": price, "volume": volume, "total_volume": 0.0, "side": 1, "trade_id": "", "minute": minute,
                        "open": 0, "high": 0, "low": 0, "average": 0, "total_amount": 0.0, "amount": 0.0, "auction": auction}
        })).unwrap()
    }

    fn folded(events: &[MarketEvent]) -> Engine {
        let mut engine = Engine::new(Calendar::default(), RuleSet::default());
        for e in events {
            engine.apply(e);
        }
        engine
    }

    fn day_of(engine: &Engine, events: &[MarketEvent]) -> SessionDay {
        session_day(engine.instruments.get(&InstrumentId::of(&events[0])).unwrap(), &Calendar::default())
    }

    /// A US partition is split by its own date: on the 2026-11-27 half day the regular session's timeline ends at 12:59
    /// and the after-hours one starts at 13:00, so a K bar never joins after-hours minutes onto the regular session.
    #[test]
    fn a_us_half_days_timelines_are_its_shortened_sessions() {
        let cal = Calendar::bundled();
        let half = timelines(cal, "futu", "US", "FULL", "2026-11-27");
        let whole = timelines(cal, "futu", "US", "FULL", "2026-11-26");
        let regular = |lines: &[Vec<i32>]| lines.iter().find(|line| line.first() == Some(&570)).cloned().unwrap();
        assert_eq!(regular(&half).last(), Some(&779));
        assert_eq!(regular(&whole).last(), Some(&959));
        assert!(half.iter().any(|line| line.first() == Some(&780) && line.last() == Some(&1019)), "13:00-16:59 after-hours");
        assert_eq!(bucket_start(785, 60, &half), 780, "13:05 is in the after-hours hour that opens at 13:00");
        assert_eq!(bucket_start(785, 60, &whole), 750, "on a whole day it is in the regular session's 12:30 hour");
        // The minutes as B keeps them: a 13:20 print's partition key reads the half day's after-hours session.
        let id = crate::accum::InstrumentId { source: "futu".into(), market: "US".into(), code: "US.MU".into(),
                                              trading_date: "2026-11-27".into(), session: "FULL".into() };
        assert_eq!(cal.segment_of(id.cal_key(false), 800).unwrap().name, "POST");
    }

    fn stock_lines() -> Vec<Vec<i32>> {
        timelines(&Calendar::default(), "shioaji", "STK", "DAY", "2026-10-16")
    }

    fn row(minute: i32, open: f64, high: f64, low: f64, close: f64, volume: f64) -> Row {
        Row(minute, Some(open), Some(high), Some(low), Some(close), volume)
    }

    fn session(days: &[(&str, Vec<Row>)]) -> SessionDoc {
        SessionDoc { daily: BTreeMap::new(),
                     intraday: days.iter().map(|(date, minutes)| ((*date).to_owned(), DayBars::of(minutes, &stock_lines()))).collect() }
    }

    /// What each date holds: its finest timeframe, that timeframe's bar count, and every timeframe it holds.
    fn holdings(session: &SessionDoc) -> Vec<(&str, i32, usize, Vec<i32>)> {
        session.intraday.iter().map(|(date, day)| {
            let finest = day.finest().unwrap();
            (date.as_str(), finest, day.frames[&finest].len(), day.frames.keys().copied().collect())
        }).collect()
    }

    fn starts(rows: &[Row]) -> Vec<i32> {
        rows.iter().map(|row| row.0).collect()
    }

    fn live_bars(live: &Value, k: i32) -> Vec<Row> {
        live["fixed_k"][format!("k{k}")].as_array().unwrap().iter().filter(|bar| bar["close"].is_f64())
            .map(|bar| row(bar["start_minute"].as_i64().unwrap() as i32, bar["open"].as_f64().unwrap(), bar["high"].as_f64().unwrap(),
                           bar["low"].as_f64().unwrap(), bar["close"].as_f64().unwrap(), bar["volume"].as_f64().unwrap())).collect()
    }

    fn stock_id(date: &str) -> SessionId<'_> {
        SessionId { source: "shioaji", market: "STK", session: "DAY", trading_date: date }
    }

    #[test]
    fn the_stored_minutes_hold_the_auctions_and_fold_to_the_bars_the_day_showed_live() {
        let mut events = vec![event(1, 1_000_000, 500.0, 540, true)];
        for (i, minute) in (541..552).enumerate() {
            events.push(event(2 + i as u64, 1_000_000 + (i as i64 % 4) * 10_000, 3.0, minute, false));
        }
        events.push(event(50, 1_020_000, 700.0, 810, true));
        let engine = folded(&events);
        let day = day_of(&engine, &events);
        assert_eq!(day.minutes[0].0, 540);
        assert_eq!(day.minutes[0].5, 500.0, "the opening auction is 09:00's");
        assert_eq!(day.minutes.last().unwrap().0, 810, "the closing auction is the 13:30 bar");
        assert_eq!(day.minutes.last().unwrap().5, 700.0);

        let inst = engine.instruments.get(&InstrumentId::of(&events[0])).unwrap();
        let after_close = (days_from_civil(2026, 10, 27) * 86_400 + (15 * 60 - 8 * 60) * 60) * 1_000_000_000;
        let (live, _) = inst.day_wire(&Calendar::default(), &RuleSet::default(), after_close, None, None);
        let stored = DayBars::of(&day.minutes, &stock_lines());
        for &k in fixed_kbar_minutes() {
            assert_eq!(stored.frames[&k], live_bars(&live, k), "the stored {k}-minute bars are the fixed K the day showed");
        }
        let daily = day.daily.unwrap();
        assert_eq!((daily[0], daily[1], daily[2], daily[3]), (live["open"].as_f64().unwrap(), live["high"].as_f64().unwrap(), live["low"].as_f64().unwrap(), live["close"].as_f64().unwrap()));
        assert_eq!(daily[4], live["volume"].as_f64().unwrap());
        for (i, field) in ["open", "high", "low", "close", "volume"].iter().enumerate() {
            assert_eq!(live["daily_bar"][field].as_f64(), Some(daily[i]), "the day's live daily bar is the stored one: {field}");
        }
    }

    #[test]
    fn a_coarser_timeframe_is_the_same_whichever_finer_one_it_came_from() {
        let minutes: Vec<Row> = (540..620).map(|m| row(m, f64::from(m), f64::from(m) + 1.0, f64::from(m) - 1.0, f64::from(m) + 0.5, 2.0)).collect();
        let lines = stock_lines();
        assert_eq!(fold(&fold(&minutes, 5, &lines), 15, &lines), fold(&minutes, 15, &lines));
        assert_eq!(fold(&fold(&fold(&minutes, 5, &lines), 15, &lines), 30, &lines), fold(&minutes, 30, &lines));
    }

    #[test]
    fn a_bar_counts_trading_minutes_so_a_lunch_break_does_not_shift_it() {
        let lines = timelines(&Calendar::default(), "futu", "HK", "DAY", "2026-10-16");
        assert_eq!(bucket_start(719, 60, &lines), 690);
        assert_eq!(bucket_start(780, 60, &lines), 690, "the bar that opened before the break takes the 30 minutes after it");
        assert_eq!(bucket_start(810, 60, &lines), 810);
    }

    #[test]
    fn a_minute_of_odd_lots_only_adds_its_volume() {
        let rows = vec![Row(540, None, None, None, None, 2.0), row(541, 10.0, 12.0, 9.0, 11.0, 3.0)];
        assert_eq!(fold(&rows, 5, &stock_lines()), vec![row(540, 10.0, 12.0, 9.0, 11.0, 5.0)]);
    }

    #[test]
    fn each_date_is_held_at_the_timeframe_its_age_calls_for_and_never_twice() {
        let minutes: Vec<Row> = (540..600).map(|m| row(m, 1.0, 1.0, 1.0, 1.0, 1.0)).collect();
        let today = "2026-11-08";
        let mut doc = session(&[("2026-11-06", minutes.clone()), ("2026-08-08", minutes.clone()), ("2026-08-07", minutes.clone()),
                                ("2026-05-01", minutes.clone()), ("2026-03-01", minutes.clone()), ("2026-01-05", minutes.clone()),
                                ("2025-12-20", minutes.clone()), ("2025-12-07", minutes)]);
        doc.daily.insert("2025-12-07".into(), [1.0; 5]);
        assert!(compact(&mut doc, &TIERS, today));
        assert_eq!(holdings(&doc), [("2025-12-20", 60, 1, vec![60]), ("2026-01-05", 60, 1, vec![60]), ("2026-03-01", 30, 2, vec![30, 60]),
                                    ("2026-05-01", 15, 4, vec![15, 30, 60]), ("2026-08-07", 5, 12, vec![5, 15, 30, 60]),
                                    ("2026-08-08", 1, 60, vec![1, 3, 5, 15, 30, 60]), ("2026-11-06", 1, 60, vec![1, 3, 5, 15, 30, 60])]);
        assert!(doc.daily.contains_key("2025-12-07"), "past every tier the daily bar stays");
        assert!(!compact(&mut doc, &TIERS, today), "nothing left to do: the file is not written again");
    }

    #[test]
    fn a_month_shorter_than_the_day_ends_at_its_last_day() {
        assert_eq!(months_before("2026-05-31", 3).unwrap(), "2026-02-28");
        assert_eq!(months_before("2026-02-15", 3).unwrap(), "2025-11-15");
    }

    #[test]
    fn a_session_goes_in_a_file_of_its_own_product_and_replaces_the_date() {
        let root = temp("publish");
        let store = Store::new(root.clone(), None);
        let minutes = vec![row(540, 1.0, 2.0, 1.0, 2.0, 3.0)];
        let first = SessionDay { daily: Some([1.0, 2.0, 1.0, 2.0, 3.0]), minutes: minutes.clone() };
        assert_eq!(store.publish(&stock_id("2026-11-05"), &[("2330".into(), first)]).unwrap(), 1);
        let second = SessionDay { daily: Some([9.0, 9.0, 9.0, 9.0, 9.0]), minutes };
        store.publish(&stock_id("2026-11-05"), &[("2330".into(), second)]).unwrap();
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        assert_eq!(doc.sessions["DAY"].daily["2026-11-05"][0], 9.0, "a refold replaces the date");
        assert_eq!(doc.sessions["DAY"].intraday["2026-11-05"].frames.keys().copied().collect::<Vec<_>>(), [1, 3, 5, 15, 30, 60],
                   "a fresh date holds every shown timeframe");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn the_aging_folds_every_file_to_its_age() {
        let root = temp("old-date");
        let store = Store::new(root.clone(), None);
        let day = SessionDay { daily: Some([1.0; 5]), minutes: (540..545).map(|m| row(m, 1.0, 1.0, 1.0, 1.0, 1.0)).collect() };
        store.publish(&stock_id("2026-07-01"), &[("2330".into(), day)]).unwrap();
        assert_eq!(store.compact_all_at("2026-11-08").unwrap(), 1);
        assert_eq!(store.compact_all_at("2026-11-08").unwrap(), 0, "aged already: not written again");
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        assert_eq!(doc.sessions["DAY"].intraday["2026-07-01"].finest(), Some(5));
        let _ = fs::remove_dir_all(root);
    }

    fn imported(date: &str, minutes: Vec<Row>) -> ImportedDay {
        ImportedDay { date: date.to_owned(), minutes, daily: None }
    }

    #[test]
    fn today_is_the_taipei_date_of_the_market_clock() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as i64;
        let (before, after) = (market_local_minute("STK", now).unwrap().0, today());
        assert!(parse_calendar_date(&after).is_some(), "{after}");
        assert!(after >= before && after <= market_local_minute("STK", now + 60_000_000_000).unwrap().0);
    }

    #[test]
    fn an_import_whose_code_is_no_file_name_is_refused() {
        let dir = temp("import-bad-code");
        let _ = fs::remove_dir_all(&dir);
        let store = Store::new(dir.clone(), None);
        let mut file = import_file(Vec::new());
        file.code = "../2330".into();
        assert!(store.import_at(&file, "2026-11-08").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    fn import_file(days: Vec<ImportedDay>) -> ImportFile {
        ImportFile { source: "shioaji".into(), market: "STK".into(), session: "DAY".into(), code: "2330".into(), days }
    }

    #[test]
    fn a_download_is_kept_at_the_finest_timeframe_its_date_may_still_hold() {
        let root = temp("import-tier");
        let store = Store::new(root.clone(), None);
        let minutes: Vec<Row> = (540..600).map(|m| row(m, 1.0, 2.0, 0.5, 1.5, 1.0)).collect();
        // The default retention, on 2026-11-08: 1m to 08-08, 5m to 06-08, 15m to 04-08, 30m to 02-08, 60m to 2025-12-08.
        let file = import_file(vec![imported("2026-09-01", minutes.clone()), imported("2026-07-01", minutes.clone()), imported("2026-03-02", minutes.clone()), imported("2025-01-02", minutes)]);
        assert_eq!(store.import_at(&file, "2026-11-08").unwrap()["imported"], 4);
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        let session = &doc.sessions["DAY"];
        assert_eq!(holdings(session), [("2026-03-02", 30, 2, vec![30, 60]), ("2026-07-01", 5, 12, vec![5, 15, 30, 60]),
                                       ("2026-09-01", 1, 60, vec![1, 3, 5, 15, 30, 60])]);
        assert!(session.daily.contains_key("2025-01-02") && !session.intraday.contains_key("2025-01-02"), "past every tier only the daily bar");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn an_imported_date_is_what_the_aging_would_have_left() {
        let minutes: Vec<Row> = (540..600).map(|m| row(m, f64::from(m), f64::from(m) + 1.0, f64::from(m) - 1.0, f64::from(m) + 0.5, 2.0)).collect();
        let today = "2026-11-08";
        let mut aged = session(&[("2026-07-01", minutes.clone())]);
        compact(&mut aged, &TIERS, today);
        let root = temp("import-aged");
        let store = Store::new(root.clone(), None);
        store.import_at(&import_file(vec![imported("2026-07-01", minutes)]), today).unwrap();
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        assert_eq!(doc.sessions["DAY"].intraday["2026-07-01"], aged.intraday["2026-07-01"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_download_never_replaces_a_date_the_store_holds() {
        let root = temp("import-held");
        let store = Store::new(root.clone(), None);
        let own = SessionDay { daily: Some([7.0; 5]), minutes: vec![row(540, 7.0, 7.0, 7.0, 7.0, 7.0)] };
        store.publish(&stock_id("2026-11-05"), &[("2330".into(), own)]).unwrap();
        let answer = store.import_at(&import_file(vec![imported("2026-11-05", vec![row(540, 1.0, 1.0, 1.0, 1.0, 1.0)])]), "2026-11-08").unwrap();
        assert_eq!((answer["imported"].as_i64(), answer["held"].as_i64()), (Some(0), Some(1)));
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        assert_eq!(doc.sessions["DAY"].daily["2026-11-05"][0], 7.0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn the_import_file_reads_as_python_writes_it() {
        let text = r#"{"source":"shioaji","market":"STK","session":"DAY","code":"2330","days":[{"date":"2026-11-05","minutes":[[540,1.0,2.0,0.5,1.5,9.0]]}]}"#;
        let file: ImportFile = serde_json::from_str(text).unwrap();
        assert_eq!(file.days[0].minutes, vec![row(540, 1.0, 2.0, 0.5, 1.5, 9.0)]);
        assert_eq!(file.days[0].daily, None);
        let with_daily = text.replace(r#""minutes""#, r#""daily":[1.0,2.0,0.5,1.5,9.0],"minutes""#);
        assert_eq!(serde_json::from_str::<ImportFile>(&with_daily).unwrap().days[0].daily, Some([1.0, 2.0, 0.5, 1.5, 9.0]));
        assert!(serde_json::from_str::<ImportFile>(&text.replace("minutes", "bars")).is_err(), "an unknown field is refused");
    }

    fn us_file(days: Vec<ImportedDay>) -> ImportFile {
        ImportFile { source: "futu".into(), market: "US".into(), session: "FULL".into(), code: "US.MU".into(), days }
    }

    /// A US download carries the whole New York date: the broker's own daily bar is kept as it is, and without one only
    /// the regular session's minutes make it -- a Sunday evening has none.
    #[test]
    fn a_us_dates_daily_bar_is_the_brokers_or_its_regular_sessions() {
        let root = temp("import-us");
        let store = Store::new(root.clone(), None);
        let minutes = vec![row(300, 90.0, 90.0, 90.0, 90.0, 1.0), row(570, 100.0, 105.0, 99.0, 104.0, 7.0), row(1000, 120.0, 120.0, 120.0, 120.0, 2.0)];
        let official = ImportedDay { date: "2026-11-05".into(), minutes: minutes.clone(), daily: Some([101.0, 106.0, 98.0, 103.0, 50.0]) };
        store.import_at(&us_file(vec![official, imported("2026-11-06", minutes), imported("2026-11-08", vec![row(1210, 1.0, 1.0, 1.0, 1.0, 1.0)])]), "2026-11-09").unwrap();
        let doc = Store::read(&store.path("futu", "US", "US.MU").unwrap()).unwrap().unwrap();
        let session = &doc.sessions["FULL"];
        assert_eq!(session.daily["2026-11-05"], [101.0, 106.0, 98.0, 103.0, 50.0]);
        assert_eq!(session.daily["2026-11-06"], [100.0, 105.0, 99.0, 104.0, 7.0]);
        assert!(!session.daily.contains_key("2026-11-08") && session.intraday.contains_key("2026-11-08"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_download_fills_the_part_of_a_date_the_store_lacks() {
        let root = temp("import-part");
        let store = Store::new(root.clone(), None);
        let id = SessionId { source: "futu", market: "US", session: "FULL", trading_date: "2026-11-05" };
        store.publish(&id, &[("US.MU".into(), SessionDay { daily: None, minutes: vec![row(570, 7.0, 7.0, 7.0, 7.0, 7.0)] })]).unwrap();
        let days = || vec![ImportedDay { date: "2026-11-05".into(), minutes: vec![row(570, 1.0, 1.0, 1.0, 1.0, 1.0)], daily: Some([2.0; 5]) },
                           ImportedDay { date: "2026-11-04".into(), minutes: Vec::new(), daily: Some([3.0; 5]) }];
        assert_eq!(store.import_at(&us_file(days()), "2026-11-09").unwrap()["imported"], 2);
        assert_eq!(store.import_at(&us_file(days()), "2026-11-09").unwrap()["held"], 2);
        let doc = Store::read(&store.path("futu", "US", "US.MU").unwrap()).unwrap().unwrap();
        let session = &doc.sessions["FULL"];
        assert_eq!(session.daily["2026-11-05"], [2.0; 5]);
        assert_eq!(session.intraday["2026-11-05"].frames[&1], [row(570, 7.0, 7.0, 7.0, 7.0, 7.0)], "the held minutes stay");
        assert!(session.daily.contains_key("2026-11-04") && !session.intraday.contains_key("2026-11-04"));
        let _ = fs::remove_dir_all(root);
    }

    /// While a US date trades after hours its live fixed K still hold the earlier sessions, bar for bar what the store
    /// will keep, and its daily bar is the regular session's; before 09:30 there is none, though the quotes carry the
    /// previous day's figures.
    #[test]
    fn a_us_days_live_bars_cover_every_session_so_far() {
        let at = |minute: i64| (days_from_civil(2026, 11, 9) * 86_400 + (minute + 5 * 60) * 60) * 1_000_000_000;
        let quote = |seq, minute: i32, ohlc, volume| us_quote(seq, at(i64::from(minute)), minute, ohlc, volume);
        let trade = |seq, minute: i32, price, volume| us_trade(seq, at(i64::from(minute)), minute, price, volume);
        let mut events = vec![quote(1, 300, [9_000_000, 9_100_000, 8_900_000, 9_050_000], 5.0), trade(2, 301, 7_000_000, 3.0)];
        let live = |events: &[MarketEvent], minute: i64| {
            let engine = folded(events);
            engine.instruments.get(&InstrumentId::of(&events[0])).unwrap().day_wire(&Calendar::default(), &RuleSet::default(), at(minute), None, None).0
        };
        assert_eq!(live(&events, 305)["daily_bar"], Value::Null);
        events.extend([trade(3, 570, 7_100_000, 4.0), trade(4, 575, 7_200_000, 4.0), quote(5, 959, [7_100_000, 7_300_000, 7_050_000, 7_250_000], 900.0),
                       trade(6, 965, 7_400_000, 2.0)]);
        let day = live(&events, 970);
        assert_eq!(day["session"], "POST");
        assert_eq!(day["daily_bar"], json!({"open": money(7_100_000), "high": money(7_300_000), "low": money(7_050_000), "close": money(7_250_000), "volume": 900}));
        let stored = DayBars::of(&day_of(&folded(&events), &events).minutes, &timelines(&Calendar::default(), "futu", "US", "FULL", "2026-11-09"));
        assert!(starts(&stored.frames[&5]).len() >= 4);
        for &k in fixed_kbar_minutes() {
            assert_eq!(stored.frames[&k], live_bars(&day, k), "{k}-minute bars");
        }
    }

    /// The quotes after the last print still move the day: its total in the minute, its daily bar. US 11-19 to 12-10 the
    /// trend's total stayed at the close, up to 29% below the quote's, until a restart replayed it.
    #[test]
    fn a_quote_after_the_last_print_is_published() {
        let at = |minute: i64| (days_from_civil(2026, 11, 9) * 86_400 + (minute + 5 * 60) * 60) * 1_000_000_000;
        let ohlc = [7_100_000, 7_300_000, 7_050_000, 7_250_000];
        let mut engine = folded(&[us_quote(1, at(959), 959, ohlc, 900.0), us_trade(2, at(959) + 1, 959, 7_250_000, 4.0)]);
        let id = InstrumentId::of(&us_quote(1, at(959), 959, ohlc, 900.0));
        let cal = Calendar::default();
        let mut live = engine.instruments.remove(&id).unwrap();
        let day = live.day_wire(&cal, &RuleSet::default(), at(959), None, None).0;
        assert_eq!(day["volume_complete"], json!(false), "the prints hold 4 of the quote's 900");
        live.projection.dirty = Default::default();
        live.apply(&cal, &RuleSet::default(), &us_quote(3, at(959) + 2, 959, ohlc, 900.0));
        assert!(!live.projection.dirty.minutes.contains(&959), "the same total says nothing new");
        live.apply(&cal, &RuleSet::default(), &us_quote(4, at(959) + 3, 959, ohlc, 1_270.0));
        assert!(live.projection.dirty.minutes.contains(&959) && live.projection.dirty.day);
        assert_eq!(live.minutes[&959].cum_last, Some(1_270.0));
        assert_eq!(live.minutes[&959].volume, Some(4.0), "the minute itself stays its prints'");
    }

    #[test]
    fn an_imported_daily_bar_is_folded_from_its_minutes() {
        let root = temp("import-daily");
        let store = Store::new(root.clone(), None);
        let minutes = vec![row(541, 11.0, 13.0, 10.5, 12.0, 5.0), row(540, 10.0, 11.0, 9.0, 11.0, 3.0), Row(542, None, None, None, None, 2.0)];
        store.import_at(&import_file(vec![imported("2026-11-05", minutes)]), "2026-11-08").unwrap();
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        assert_eq!(doc.sessions["DAY"].daily["2026-11-05"], [10.0, 13.0, 9.0, 12.0, 10.0], "minute order; an odd lot's volume counts");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn an_unreadable_file_is_never_overwritten_and_fails_the_publish() {
        let root = temp("broken");
        let store = Store::new(root.clone(), None);
        let path = store.path("shioaji", "STK", "2330").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "{broken").unwrap();
        let day = SessionDay { daily: Some([1.0; 5]), minutes: Vec::new() };
        assert!(store.publish(&stock_id("2026-11-05"), &[("2330".into(), day)]).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{broken");
        assert_eq!(store.compact_all_at("2026-11-08").unwrap(), 0, "the rest of the store is still aged");
        let _ = fs::remove_dir_all(root);
    }

    /// A Taiwan stock's day: 60-minute bars open on the hour from 09:00, and the last one (13:00) runs through 13:30, the
    /// minute of the closing auction, as the live day's k60 does.
    #[test]
    fn taiwan_60_minute_bars_open_on_the_hour_and_the_last_takes_the_closing_auction() {
        let root = temp("tw-60");
        let store = Store::new(root.clone(), None);
        let minutes: Vec<Row> = (540..=810).map(|m| row(m, 10.0, 11.0, 9.0, 10.0, 1.0)).collect();
        store.publish(&stock_id("2026-11-27"), &[("2330".into(), SessionDay { daily: None, minutes })]).unwrap();
        let doc = Store::read(&store.path("shioaji", "STK", "2330").unwrap()).unwrap().unwrap();
        let hours = &doc.sessions["DAY"].intraday["2026-11-27"].frames[&60];
        assert_eq!(starts(hours), [540, 600, 660, 720, 780]);
        assert_eq!(hours.iter().map(|bar| bar.5).collect::<Vec<_>>(), [60.0, 60.0, 60.0, 60.0, 31.0], "13:00 through the 13:30 auction");
        assert_eq!(starts(&doc.sessions["DAY"].intraday["2026-11-27"].frames[&30]).last(), Some(&810), "271 minutes: the 13:30 auction is a 30-minute bar of its own");
        let _ = fs::remove_dir_all(root);
    }

    /// The US 2026-11-27 half day closes at 13:00: the 12:30 hour holds only 12:30-12:59 and a 13:00 bar opens the
    /// after-hours session. On a whole day (11-25) the 12:30 hour runs to 13:29.
    #[test]
    fn a_us_half_day_is_cut_at_its_1300_close() {
        let root = temp("us-half");
        let store = Store::new(root.clone(), None);
        let minutes: Vec<Row> = (570..1020).map(|m| row(m, 100.0, 101.0, 99.0, 100.0, 1.0)).collect();
        for date in ["2026-11-25", "2026-11-27"] {
            let id = SessionId { source: "futu", market: "US", session: "FULL", trading_date: date };
            store.publish(&id, &[("US.MU".into(), SessionDay { daily: None, minutes: minutes.clone() })]).unwrap();
        }
        let doc = Store::read(&store.path("futu", "US", "US.MU").unwrap()).unwrap().unwrap();
        let hour = |date: &str, start: i32| doc.sessions["FULL"].intraday[date].frames[&60].iter().find(|bar| bar.0 == start).cloned();
        assert_eq!(hour("2026-11-27", 750).map(|bar| bar.5), Some(30.0), "12:30-12:59 is the regular session's last hour");
        assert_eq!(hour("2026-11-27", 780).map(|bar| bar.5), Some(60.0), "13:00 opens the after-hours session");
        assert_eq!(hour("2026-11-25", 750).map(|bar| bar.5), Some(60.0));
        assert_eq!(hour("2026-11-25", 780), None, "13:00 is inside the 12:30 hour of a whole day");
        let five = &doc.sessions["FULL"].intraday["2026-11-27"].frames[&5];
        assert!(starts(five).contains(&775) && starts(five).contains(&780));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn the_retention_has_to_name_every_tier_coarser_ones_no_shorter() {
        assert_eq!(parse_retention(&json!({"months": {"1": 2, "5": 2, "15": 3, "30": 4, "60": 5}})).unwrap(), [(1, 2), (5, 2), (15, 3), (30, 4), (60, 5)]);
        assert!(parse_retention(&json!({"months": {"1": 2, "5": 2, "15": 3, "30": 4}})).is_err());
        assert!(parse_retention(&json!({"months": {"1": 9, "5": 2, "15": 3, "30": 4, "60": 5}})).is_err());
        assert!(parse_retention(&json!({"months": {"1": 2, "3": 2, "5": 2, "15": 3, "30": 4, "60": 5}})).is_err(), "3 minutes is no tier");
        assert!(parse_retention(&json!({"months": {"1": 0, "5": 2, "15": 3, "30": 4, "60": 5}})).is_err());
    }
}
