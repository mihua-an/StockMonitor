//! The one-shot historical materialization job (`analysis_runtime --materialize ...`): sealed durable market data ->
//! the historical store (`<out-dir>/source=../market=../trading_date=../session=../<CODE>/{events.jsonl.gz, state.json,
//! manifest.json}`), read by service/market/history/historical_store.py; the events are packed as they are written
//! (market_runtime partition_events.rs). The job never writes into the store itself:
//! each partition is written and verified in the job's staging folder, then handed to the store's manager
//! (market_runtime historical_store.rs), which under the store lock either renames it into place and updates the
//! date's `totals.json`, or drops it when retention (設定 → 資料儲存, against A's rollover cutoffs at that moment)
//! already removes it -- a date the rollover put past retention while the job ran is never written back.
//!
//! Not a long-running process. Health spawns it per sealed session identity (health/materializer_job_runner.js) as
//! the job's lifecycle owner; whether a session is sealed, and what its result means for materialization_status, stays
//! the per-source orchestrator's (SessionOrchestrator for Shioaji, FutuSessionLifecycleCoordinator for Futu).
//!
//! The job folds the partition with Rust B's canonical engine, not a third engine of its own (one that called
//! every sequence rejection a data gap and kept its own simtrade rule): the same minute bars, volume and gap
//! marking the live analysis projection holds -- and the completeness it reports rests only on explicit loss
//! evidence: a damaged WAL, events the producer said it dropped (flags.gap_before), volume the exchange's cumulative
//! total proves was never delivered, and the orchestrator's own claim: the session's, and per code the broker-connection
//! outages its session evidence holds during trading (`--gap-codes`). Duplicate and out-of-order events are counted
//! on their own; they are not loss.
//!
//! Deterministic: the same WAL and identity always give the same files (safe to re-run), and nothing live is touched.
//! `--code *` materializes every instrument of the (source, market, trading_date, session) found in the WAL -- Shioaji
//! seals the whole STK session as one unit, Futu seals per code.
//!
//! A closed session's gaps filled from the broker's history afterwards (`--input store`, scripts/fill_history_gaps.py):
//! the job reads the session's partitions from the historical store instead of the WAL (pruned by then), adds each
//! code's fill (`--fills-dir`: `<CODE>.jsonl`, backfill events numbered after the partition's own), and folds them
//! again. A `--code *` job also folds each fill whose code has no partition (a whole session the store never got,
//! history_gaps.rs session_windows) into a new one: filled, so `repaired`. Events the user decided are void (`--voided-events`, market_runtime voided.rs) are left out whichever
//! the input is: a removal the user decided, not a loss.
//!
//! `repaired` (user 11-06): its prints (an index: its minutes) are filled and nothing else proves a loss, but what the
//! broker's history cannot give back -- the book (BidAsk) of the gap -- is still missing, so it is NOT complete: a
//! validation set, never training data (daily_summary `tick_complete` counts only `complete` codes). A session's
//! claim of `repaired` (Market Runtime's evidence: a restart's gap filled live) makes a code with no other loss
//! `repaired`. A refold from the store never makes a code more complete than its partition was: a code that got a fill
//! and whose volume holes are closed is `repaired`, one that got none keeps what it was, and one whose fill could not
//! resolve its gaps (`--unresolved-codes`) is `gap_detected`.
//!
//! A whole session (`--code *`) of a scope with 量變 (Shioaji STK DAY, Futu US) also publishes its date's volume
//! baseline (`--volume-baseline-root`, baseline_publish.rs) from the same fold, after the daily summary; a failure
//! fails the job like the summary's. The result counts what it wrote apart: `market_event_count` (the events Market
//! Runtime accepted, plus what a fill added: `backfill_event_count`) and `control_event_count` (Market Runtime's own
//! coverage and loss records, which its session evidence never counts as accepted); `total_event_count` is both.
//!
//! An instrument the session holds nothing of but Market Runtime's subscription records (subscribed, never sent a quote, a
//! print, a book or a reference) is no partition: a partition says what traded, and the earliest TXF month stored in a session is
//! read as its near month (market_runtime storage.rs `category`) -- the expired month's subscription record on its last
//! night made the new near month a far one, which retention removes. It does not vanish either: the result names it
//! (`no_market_data`, with the loss evidence it had; the ledger keeps the result and the 收盤整理 card shows it), the daily
//! summary keeps its name and counts its loss in the day's verdict, and to the fill it is a code without a partition.
//! Only a session read from the WAL is sorted so: a refold from the store re-reads the partitions that are there.
//!
//! Progress: a whole STK session is minutes of work, so the job reports where it is on stderr with the export's
//! progress lines (dataset.rs `Progress`, `date` = the trading date): `read` (the WAL's segments checked and the
//! session's events picked from them, market_runtime wal.rs `scan_session`; counted in MB of WAL), `write` (partitions
//! folded, written and verified, by `WRITERS` codes at a time; counted in the events of the codes found) and, for a summarized market,
//! `summary` (the session's daily summary). Health turns them into the 收盤整理 progress the data center shows
//! (health/materializer_job_runner.js); its time left is estimated from these counts (closing_progress.py).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};

use market_runtime::event::{MarketEvent, Payload, COVERAGE_CONTROL, LOSS_CONTROL};
use market_runtime::wal_session::{belongs, clean, Ledger};
use market_runtime::partition_events;
use market_runtime::replay::Partition;
use market_runtime::volume as vol;
use market_runtime::voided::Voided;
use market_runtime::wal;
use serde_json::{json, Map, Value};

use crate::accum::{InstrumentId, Instrument};
use crate::daily_summary;
use crate::dataset::Progress;
use market_runtime::calendar::Calendar;
use crate::engine::Engine;
use crate::kbar_store;
use crate::rules::RuleSet;
use market_runtime::cli::Flags;

const WILDCARD_CODE: &str = "*";
const KNOWN_MARKETS: &[&str] = &["STK", "IDX", "FUT", "US", "HK", "SH", "SZ", "CC"];
const STATE_SCHEMA: &str = "historical-state-v3";

/// Reject identities that can never match a real partition (never success, never retried).
fn validate_identity(source: &str, market: &str, trading_date: &str, session: &str) -> Result<(), String> {
    let date_ok = market_runtime::event::parse_calendar_date(trading_date).is_some();
    if source.trim().is_empty() || session.trim().is_empty() || !date_ok || !KNOWN_MARKETS.contains(&market.to_ascii_uppercase().as_str()) {
        return Err(format!("invalid identity source={source} market={market} trading_date={trading_date} session={session}"));
    }
    Ok(())
}


use market_runtime::fsutil::atomic_write;
use market_runtime::historical_store::{is_hidden, PartitionKey, Published, Staging, Store, StoreConfig};

/// Per-lane (quote / trade / orderbook / minute_bar) counts: diagnostics only, never a completeness signal.
fn lane_report(events: &[MarketEvent]) -> Value {
    let mut lanes: BTreeMap<&str, (u64, u64, u64)> = BTreeMap::new();
    for e in events {
        let entry = lanes.entry(e.payload.stream_key()).or_insert((0, e.sequence, e.sequence));
        entry.0 += 1;
        entry.2 = e.sequence;
    }
    Value::Object(lanes.into_iter().map(|(lane, (events, first, last))| {
        (lane.to_string(), json!({"events": events, "first_sequence": first, "last_sequence": last}))
    }).collect())
}

/// The historical state of one folded instrument: the summary, the minute bars B holds, and the last book.
fn state_of(inst: &Instrument, events: &[MarketEvent]) -> Value {
    let minutes: Vec<_> = inst.minutes.values().filter(|m| m.close.is_some()).collect();
    let mut trend = Map::new();
    for m in &minutes {
        trend.insert(m.minute.to_string(), json!({
            "minute": m.minute, "open": m.open, "high": m.high, "low": m.low, "close": m.close,
            "volume": m.volume.unwrap_or(0.0), "average": m.average.unwrap_or(0), "amount": m.amount.unwrap_or(0.0),
            "quality": m.quality.name(), "unattributed_volume": m.unattributed_volume,
        }));
    }
    let unattributed: f64 = inst.minutes.values().map(|m| m.unattributed_volume).sum();
    let seen: f64 = inst.minutes.values().filter_map(|m| m.volume).sum();
    let amount: f64 = minutes.iter().filter_map(|m| m.amount).sum();
    // Open / high / low are the K-bar file's daily bar (minutes that traded, a US day's regular session).
    let daily = kbar_store::daily_bar(inst, Calendar::bundled());
    let open = daily.map_or(0, |d| d.open);
    let high = daily.map_or(0, |d| d.high);
    let low = daily.map_or(0, |d| d.low);
    let current = minutes.last().and_then(|m| m.close).unwrap_or(0);
    // The book a reader shows for the session is its newest by exchange time (max_by_key keeps the last of equal
    // times, durable order), as the source sent it: the rule the live book follows (features.rs, accum.rs).
    let book = events.iter().filter_map(|e| match &e.payload {
        Payload::OrderBook { bids, asks, simtrade } if !*simtrade => Some((e.exchange_ts_ns, bids, asks)),
        _ => None,
    }).max_by_key(|(ts, ..)| *ts).map(|(_, bids, asks)| (bids, asks));
    let levels = |side: Option<&Vec<market_runtime::event::BookLevel>>| -> Value {
        Value::Array(side.into_iter().flatten().map(|l| json!({"price": l.price, "volume": l.volume})).collect())
    };
    let mut state = json!({
        "summary": {"open": open, "high": high, "low": low, "current": current,
                    // The price the day's move is measured from (Reference::comparison_price: the reference price, else
                    // 昨收); null when the provider published neither.
                    "reference_price": inst.price.reference.comparison_price(),
                    // The day's official 漲停 / 跌停 (null when the provider published none), for 歷史回放's list.
                    "limit_up": inst.price.reference.limit_up, "limit_down": inst.price.reference.limit_down,
                    // The day's volume: the seen prints' plus what the exchange's total proves traded unseen.
                    "total_volume": vol::wire(seen + unattributed), "unattributed_volume": vol::wire(unattributed),
                    "total_amount": inst.price.total_amount.unwrap_or(amount)},
        "minute_trend": trend,
        "bids": levels(book.map(|(b, _)| b)), "asks": levels(book.map(|(_, a)| a)),
    });
    // The minute a US date's regular session closed (exclusive: 960, or 780 on a half day): which days close early is this
    // process's calendar to say, and a reader of the stored day has none (service/trade_simulator/day_file.py).
    if let Some(regular) = Calendar::bundled().segments(inst.cal_key()).iter().find(|s| s.name == "REGULAR") {
        state["regular_close"] = json!(regular.end + 1);
    }
    state
}

struct Outcome {
    code: String,
    /// This code's daily-summary entry (daily_summary.rs), for a summarized market.
    summary: Option<Value>,
    /// What this code adds to its K-bar file (kbar_store.rs).
    kbar_day: Option<kbar_store::SessionDay>,
    /// This code's 量變 baseline minutes (baseline_publish.rs), for a scope that has one.
    baseline: Option<Map<String, Value>>,
    /// Every event written to the partition: the market events Market Runtime accepted, the ones a fill added
    /// (`backfill_count`), and Market Runtime's own coverage and loss records (`control_count`), which its session
    /// evidence never counts as accepted.
    event_count: usize,
    control_count: usize,
    backfill_count: usize,
    completeness: &'static str,
    loss: Vec<String>,
    /// Where the partition is in the store; None when retention already removes it and it was dropped.
    store_dir: Option<PathBuf>,
}

impl Outcome {
    fn manifest_path(&self) -> Option<PathBuf> {
        self.store_dir.as_ref().map(|dir| dir.join("manifest.json"))
    }
}

/// One job's identity and inputs: what every partition of it shares.
struct Job {
    data_dir: PathBuf,
    source: String,
    market: String,
    code: String,
    logical_code: Option<String>,
    trading_date: String,
    session: String,
    /// The orchestrator's own claim (its session-finalization record): never trusted alone, never ignored.
    claimed: String,
    /// The codes the orchestrator's session evidence holds a broker-connection outage of during trading for
    /// (`--gap-codes`, comma separated): the exchange streamed them nothing for that span and never re-sends it.
    gap_codes: BTreeSet<String>,
    /// The codes whose every such outage was filled from the broker's history and verified (`--repaired-codes`): their
    /// prints are whole again, the book of those spans is not, so `repaired` at best.
    repaired_codes: BTreeSet<String>,
    /// Where a whole Shioaji STK / IDX session's daily summary goes (daily_summary.rs); None = not written.
    daily_summary_dir: Option<PathBuf>,
    /// Where a whole session's 量變 baseline goes (`<root>/<source>/volume_baseline`, baseline_publish.rs); None =
    /// not written.
    volume_baseline_root: Option<PathBuf>,
    /// The K-bar store (`--kbar-dir`, kbar_store.rs); None = not written.
    kbars: Option<kbar_store::Store>,
    rules: RuleSet,
    /// `--input store`: the session's partitions from the historical store (with fills), not the WAL.
    from_store: bool,
    fills_dir: Option<PathBuf>,
    /// The void events (`--voided-events`, market_runtime voided.rs): left out of the session, from the WAL or the store.
    voided: Voided,
    /// Codes whose fill could not resolve their gaps (`--unresolved-codes`).
    unresolved: BTreeSet<String>,
    /// The historical store (`--out-dir`) and its retention inputs: A's rollover cutoffs (`--rollover-cutoffs`), the
    /// storage_retention revision (`--retention-config-root`: the settings store, read for that domain only -- the fold's
    /// rules come from `--config-root`) and the ledgers' traded codes (`--traded-codes-dir`).
    store: Store,
    /// The Shioaji stocks a session read from the WAL keeps (decisions.md 哪些行情會留在本地): the background list's
    /// stocks when the job runs and the codes an account ledger traded. Every stock of the day is in the WAL -- the ones
    /// only looked at too -- and only these are materialized. None: the settings store is not named (a test or a
    /// tool), nothing is sorted out.
    kept_stocks: Option<BTreeSet<String>>,
}

/// The stocks a Shioaji session keeps (`Job::kept_stocks`). Err: the background list exists and cannot be read -- the
/// job fails and is retried, never run on a guess.
fn kept_stocks(config_root: &Path, traded_codes_dir: Option<&Path>) -> Result<(BTreeSet<String>, Option<String>), String> {
    use market_runtime::config_store::{read_active_revision, RevisionRead};
    let mut kept = BTreeSet::new();
    match read_active_revision(config_root, "background") {
        RevisionRead::Absent => {} // not an error: no background list saved yet keeps no stock
        RevisionRead::Unusable(reason) => return Err(format!("the background list cannot be read: {reason}")),
        RevisionRead::Active(doc) => {
            let items: Vec<market_runtime::demand::BackgroundItem> = serde_json::from_value(doc["values"]["items"].clone())
                .map_err(|e| format!("the background list's items do not parse: {e}"))?;
            kept.extend(items.into_iter().filter(|i| i.source.eq_ignore_ascii_case("shioaji") && i.market.eq_ignore_ascii_case("STK"))
                .map(|i| i.code.trim().to_uppercase()));
        }
    }
    // The traded codes stay whatever the list says (retention keeps them forever). None published yet: reported with
    // the job's result, the list alone decides.
    let mut traded_error = None;
    match traded_codes_dir.map(market_runtime::storage::kept_codes) {
        Some(Ok(codes)) => kept.extend(codes.get(&("shioaji".to_string(), "STK".to_string())).into_iter().flatten().cloned()),
        Some(Err(e)) => traded_error = Some(e),
        None => {}
    }
    Ok((kept, traded_error))
}

impl Job {
    /// Err(refusal) is a terminal answer: a missing argument (invalid_request) or an invalid identity.
    fn parse(flags: &Flags, rules: RuleSet) -> Result<Self, Value> {
        let require = |name: &str| flags.required(name).map(str::to_owned)
            .map_err(|error| json!({"ok": false, "status": "invalid_request", "outcome": "invalid_request", "error": error}));
        let out_dir = PathBuf::from(require("--out-dir")?);
        let store = Store::new(StoreConfig { root: out_dir, cutoffs: flags.get("--rollover-cutoffs").map(PathBuf::from),
            config_root: flags.get("--retention-config-root").map(PathBuf::from), traded_codes_dir: flags.get("--traded-codes-dir").map(PathBuf::from) });
        let from_store = match flags.get("--input") {
            None | Some("wal") => false,
            Some("store") => true,
            Some(other) => return Err(json!({"ok": false, "status": "invalid_request", "outcome": "invalid_request",
                "error": format!("--input: expected wal or store, got {other}")})),
        };
        // A list that cannot be read or does not validate refuses the job: a session is never materialized with events
        // the user decided to remove.
        let voided = Voided::load(flags.get("--voided-events").map(Path::new)).map_err(|error| json!({"ok": false,
            "status": "invalid_request", "outcome": "invalid_request", "error": format!("--voided-events: {error}")}))?;
        // Only a Shioaji session read from the WAL is sorted: a refold from the store re-reads what was kept.
        let sorted = !from_store && flags.get("--source").is_some_and(|s| s.eq_ignore_ascii_case("shioaji"));
        let (kept_stocks, traded_codes_error) = match flags.get("--retention-config-root").filter(|_| sorted) {
            None => (None, None),
            Some(root) => match kept_stocks(Path::new(root), flags.get("--traded-codes-dir").map(Path::new)) {
                Ok((kept, error)) => (Some(kept), error),
                Err(error) => return Err(json!({"ok": false, "status": "retryable", "outcome": "retryable", "error": error})),
            },
        };
        if let Some(error) = &traded_codes_error {
            eprintln!("[materialize] the ledgers' traded codes cannot be read ({error}): the background list alone keeps stocks");
        }
        let job = Job {
            kept_stocks,
            data_dir: if from_store { PathBuf::new() } else { PathBuf::from(require("--data-dir")?) },
            from_store,
            fills_dir: flags.get("--fills-dir").map(PathBuf::from),
            voided,
            unresolved: flags.get("--unresolved-codes").unwrap_or("").split(',').map(|c| c.trim().to_uppercase())
                .filter(|c| !c.is_empty()).collect(),
            source: require("--source")?,
            market: require("--market")?,
            code: require("--code")?,
            logical_code: flags.get("--logical-code").map(str::to_owned),
            trading_date: require("--trading-date")?,
            session: require("--session")?,
            claimed: flags.get("--completeness").unwrap_or("gap_detected").to_owned(),
            gap_codes: flags.get("--gap-codes").unwrap_or("").split(',').map(|c| c.trim().to_uppercase())
                .filter(|c| !c.is_empty()).collect(),
            repaired_codes: flags.get("--repaired-codes").unwrap_or("").split(',').map(|c| c.trim().to_uppercase())
                .filter(|c| !c.is_empty()).collect(),
            daily_summary_dir: flags.get("--daily-summary-dir").map(PathBuf::from),
            volume_baseline_root: flags.get("--volume-baseline-root").map(PathBuf::from),
            kbars: flags.get("--kbar-dir").map(|dir| kbar_store::Store::new(PathBuf::from(dir), flags.get("--retention-config-root").map(PathBuf::from))),
            rules,
            store,
        };
        let refuse = |error: String| Err(json!({"ok": false, "status": "invalid_identity", "outcome": "invalid_identity", "error": error}));
        if let Err(error) = validate_identity(&job.source, &job.market, &job.trading_date, &job.session) {
            return refuse(error);
        }
        // A named code (and its logical code) becomes a directory name: a path component, never "..", a separator or
        // an absolute path. Refused terminally, before the WAL is read.
        if !job.wildcard() {
            for value in [Some(&job.code), job.logical_code.as_ref()].into_iter().flatten() {
                if let Err(error) = job.partition(value) {
                    return refuse(format!("invalid code {value:?}: {error}"));
                }
            }
        }
        Ok(job)
    }

    fn wildcard(&self) -> bool {
        self.code == WILDCARD_CODE
    }

    /// Takes out the instruments this session does not keep (rollover::kept_at_materialization) and names them.
    fn drop_not_kept(&self, by_symbol: &mut BTreeMap<String, Vec<MarketEvent>>) -> Vec<String> {
        let Some(kept) = &self.kept_stocks else { return Vec::new() };
        let mut dropped = Vec::new();
        by_symbol.retain(|symbol, _| {
            let code = symbol.splitn(3, ':').nth(2).unwrap_or(symbol);
            let keep = market_runtime::rollover::kept_at_materialization(&self.source, &self.market, code, |c| kept.contains(&c.to_uppercase()));
            if !keep {
                dropped.push(code.to_owned());
            }
            keep
        });
        dropped
    }

    fn partition(&self, code: &str) -> Result<Partition, String> {
        Partition::new(&self.source, &self.market, code, &self.trading_date, &self.session).map_err(|e| e.to_string())
    }

    fn symbol_prefix(&self) -> String {
        format!("{}:{}:", self.source.to_lowercase(), self.market.to_uppercase())
    }

    fn key(&self, logical_code: &str) -> PartitionKey {
        PartitionKey::new(&self.source, &self.market, &self.trading_date, &self.session, logical_code)
    }

    fn stage(&self) -> Result<Staging, String> {
        self.store.stage().map_err(|e| format!("staging in {}: {e}", self.store.root().display()))
    }
}

/// What the WAL holds for the job: its events by symbol (each in durable order) and the WAL's integrity.
struct SessionInput {
    by_symbol: BTreeMap<String, Vec<MarketEvent>>,
    /// Why the WAL cannot vouch for this session: damaged records, or durable sequences missing next to or inside the
    /// session's own range (a lost segment between two readable ones). None = it can.
    wal_loss: Option<String>,
    wal_integrity: Value,
}

/// The session's partitions from the historical store, each with its fill and without the events left out. The
/// fill's events take durable sequences after the partition's own, in their order (as a live fill arrives after the
/// prints around it).
fn read_store(job: &Job) -> Result<SessionInput, String> {
    let session_dir = job.key("").session_dir(job.store.root());
    let mut by_symbol: BTreeMap<String, Vec<MarketEvent>> = BTreeMap::new();
    // No folder: the session has no partition yet; its fills are its codes.
    let dirs: Vec<PathBuf> = market_runtime::fsutil::list_dir(&session_dir).map_err(|e| format!("{}: {e}", session_dir.display()))?
        .into_iter().filter(|p| p.is_dir() && !is_hidden(p)).collect();
    let mut excluded = 0usize;
    for dir in dirs {
        let code = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !job.wildcard() && !code.eq_ignore_ascii_case(job.logical_code.as_deref().unwrap_or(&job.code)) {
            continue;
        }
        // A partition its manifest does not vouch for refuses the job: refolded, its damage would be committed as
        // the new partition's content.
        let mut events = crate::verify::committed_events(&dir)?;
        let before = events.len();
        events.retain(|e| !job.voided.covers(e));
        excluded += before - events.len();
        let Some(symbol) = events.first().map(|e| e.symbol.clone()) else { continue };
        if let Some(fill) = job.fills_dir.as_ref().map(|d| d.join(format!("{}.jsonl", code.to_uppercase()))).filter(|p| p.is_file()) {
            let mut next = events.iter().map(|e| e.durable_sequence).max().unwrap_or(0);
            for mut e in read_fill(&fill)? {
                if e.symbol != symbol {
                    return Err(format!("{}: an event of {} in the fill of {symbol}", fill.display(), e.symbol));
                }
                next += 1;
                e.durable_sequence = next;
                events.push(e);
            }
        }
        by_symbol.insert(symbol, events);
    }
    // A code the session should have held and has no partition of (history_gaps.rs session_windows): its fill alone is
    // its partition. Each event takes the session's durable sequence at its exchange time (session_timeline), so a
    // fold of the whole date (the training export merges every partition by durable sequence) meets it where it
    // would have streamed: numbered from 1 it came before every other event of the day -- its close seen at the open.
    if let (true, Some(fills)) = (job.wildcard(), job.fills_dir.as_ref()) {
        let mut timeline: Option<Vec<(i64, u64)>> = None;
        let held: BTreeSet<String> = by_symbol.keys().map(|s| s.to_uppercase()).collect();
        let fill_paths: Vec<PathBuf> = market_runtime::fsutil::list_dir(fills).map_err(|e| format!("{}: {e}", fills.display()))?
            .into_iter().filter(|p| p.is_file() && p.extension().is_some_and(|x| x == "jsonl")).collect();
        let prefix = job.symbol_prefix().to_uppercase();
        for path in fill_paths {
            let code = path.file_stem().map(|n| n.to_string_lossy().to_uppercase()).unwrap_or_default();
            if held.contains(&format!("{prefix}{code}")) {
                continue;
            }
            let mut events = read_fill(&path)?;
            if events.is_empty() {
                continue;
            }
            if timeline.is_none() {
                timeline = Some(session_timeline(job, &by_symbol)?);
            }
            let timeline = timeline.as_ref().expect("set above");
            events.sort_by_key(|e| e.exchange_ts_ns);
            for e in events.iter_mut() {
                if !e.symbol.eq_ignore_ascii_case(&format!("{prefix}{code}")) {
                    return Err(format!("{}: an event of {} in the fill of {code}", path.display(), e.symbol));
                }
                e.durable_sequence = sequence_at(timeline, e.exchange_ts_ns);
            }
            if let Some(symbol) = events.first().map(|e| e.symbol.clone()) {
                by_symbol.insert(symbol, events);
            }
        }
    }
    Ok(SessionInput { by_symbol, wal_loss: None,
        wal_integrity: json!({"status": "FROM_STORE", "voided_events": excluded, "voided": job.voided.fingerprint()}) })
}

/// The events of a fill file (the provider's answer to a gap: no partition, so no manifest), in file order; Err on a
/// line that is no current market event. Lines are numbered as a partition's are (replay::read_lines).
fn read_fill(path: &Path) -> Result<Vec<MarketEvent>, String> {
    let file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut events = Vec::new();
    market_runtime::replay::read_lines(std::io::BufReader::new(file), |e| format!("{}: {e}", path.display()), |number, line| {
        events.push(MarketEvent::decode_slice(line).map_err(|e| format!("{} line {number}: {}", path.display(), e.reason()))?);
        Ok(())
    })?;
    Ok(events)
}

/// The session's events in exchange time, as (exchange ns, the largest durable sequence up to then): the other codes of
/// this session already read, or -- none, a market whose every code is a fill -- the partitions of the source's other
/// markets on the same date and session (an index day: its stocks). Only events that streamed in: a backfill event's
/// sequence is where it was written (after the prints around it, or after a refolded partition's own), not its time.
/// Empty when the date holds nothing else.
fn session_timeline(job: &Job, held: &BTreeMap<String, Vec<MarketEvent>>) -> Result<Vec<(i64, u64)>, String> {
    #[derive(serde::Deserialize, Default)]
    struct StampFlags {
        #[serde(default)]
        backfill: bool,
    }
    #[derive(serde::Deserialize)]
    struct Stamp {
        durable_sequence: u64,
        exchange_ts_ns: i64,
        #[serde(default)]
        flags: StampFlags,
    }
    let mut stamps: Vec<(i64, u64)> = held.values().flatten().filter(|e| !e.flags.backfill)
        .map(|e| (e.exchange_ts_ns, e.durable_sequence)).collect();
    if stamps.is_empty() {
        let source_dir = job.key("").source_dir(job.store.root());
        let own = format!("market={}", job.market.to_uppercase());
        // No folder: nothing else is stored.
        let markets = market_runtime::fsutil::list_dir(&source_dir).map_err(|e| format!("{}: {e}", source_dir.display()))?;
        for market in markets.into_iter().filter(|p| p.is_dir() && p.file_name().is_some_and(|n| n != own.as_str())) {
            let Some(market_code) = market.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_prefix("market=")) else { continue };
            let session_dir = PartitionKey::new(&job.source, market_code, &job.trading_date, &job.session, "").session_dir(job.store.root());
            // No folder: that market has no such session.
            let codes = market_runtime::fsutil::list_dir(&session_dir).map_err(|e| format!("{}: {e}", session_dir.display()))?;
            for code in codes.into_iter().filter(|p| p.is_dir() && !is_hidden(p)) {
                partition_events::read(&code, |number, line| {
                    let stamp: Stamp = serde_json::from_slice(line)
                        .map_err(|e| format!("{} line {number}: {e}", code.display()))?;
                    if !stamp.flags.backfill {
                        stamps.push((stamp.exchange_ts_ns, stamp.durable_sequence));
                    }
                    Ok::<(), String>(())
                })?;
            }
        }
    }
    stamps.sort_unstable();
    let mut highest = 0u64;
    for stamp in stamps.iter_mut() {
        highest = highest.max(stamp.1);
        stamp.1 = highest;
    }
    Ok(stamps)
}

/// The durable sequence a filled event at `ts` takes: the largest of the session's events up to it, the session's
/// first before them all (1 when the timeline is empty).
fn sequence_at(timeline: &[(i64, u64)], ts: i64) -> u64 {
    match timeline.partition_point(|(t, _)| *t <= ts) {
        0 => timeline.first().map_or(1, |(_, s)| *s),
        n => timeline[n - 1].1,
    }
}

/// `read` counts the WAL in these.
const MB: u64 = 1_000_000;

/// Integrity first: a session read across WAL damage is never complete. Only this session's records are decoded and
/// kept; a single-code job keeps only its own symbol (never every instrument of the date/session, picked from afterwards).
fn read_session(job: &Job, progress: &mut Progress) -> Result<SessionInput, String> {
    if !job.data_dir.exists() {
        return Err(format!("WAL data dir does not exist: {}", job.data_dir.display()));
    }
    let date = job.trading_date.as_str();
    let prefix = job.symbol_prefix();
    let select = wal::SessionSelect { trading_date: job.trading_date.clone(), session: job.session.clone(),
        only_symbol: (!job.wildcard()).then(|| format!("{}{}", prefix, job.code.to_uppercase())), symbol_prefix: prefix };
    progress.start(date, "read", 0);
    let mut megabytes = 0u64;
    // `span`: the durable sequences of this trading date and session, every instrument -- a sequence gap touching it may
    // have held this session's events. Records of an older format are refused by the reader and reported with the integrity.
    let wal::SessionScan { events, span, old_format, integrity, removed } = wal::scan_session(&job.data_dir, &select, |read, total| {
        megabytes = total.div_ceil(MB);
        progress.tick(date, "read", read / MB, megabytes);
    }).map_err(|e| format!("WAL read failed: {e}"))?;
    progress.end(date, "read", megabytes);
    let mut by_symbol: BTreeMap<String, Vec<MarketEvent>> = BTreeMap::new();
    let mut voided = 0u64;
    for event in events {
        // Which events are the session's history is the one rule the WAL session read shares (wal_session.rs).
        if !belongs(&event, &job.trading_date, &job.session) {
            continue;
        }
        if job.voided.covers(&event) {
            voided += 1;
        } else {
            by_symbol.entry(event.symbol.clone()).or_default().push(event);
        }
    }
    // A gap (p, n) misses p+1..n-1. One that touches the session's span (adjacent included: the session's first or
    // last events) cannot be proven unrelated to it; one wholly outside it lies between events of other sessions.
    let gaps: Vec<(u64, u64)> = match span {
        Some((lo, hi)) => integrity.sequence_gaps.iter().copied().filter(|(p, n)| *n >= lo && *p <= hi).collect(),
        None => Vec::new(),
    };
    // Damage is judged like a gap: an unknown end counts as touching, one wholly outside the span is another session's.
    let corrupt = span.map_or(0, |(lo, hi)| integrity.corruption.iter()
        .filter(|c| c.first_valid_after.is_none_or(|n| n >= lo) && c.last_valid_before.is_none_or(|p| p <= hi)).count());
    let wal_loss = if corrupt > 0 {
        Some(format!("WAL damaged ({corrupt} corrupt records across this session)"))
    } else if !gaps.is_empty() {
        Some(format!("{} durable-sequence gaps in the WAL across this session, first after {}", gaps.len(), gaps[0].0))
    } else {
        None
    };
    Ok(SessionInput { by_symbol, wal_loss,
        wal_integrity: json!({"status": integrity.status, "corruption": integrity.corruption.len(), "sequence_gaps": gaps,
            "old_format_refused": old_format, "segments_removed_while_read": removed,
            "voided_events": voided, "voided": job.voided.fingerprint()}) })
}

/// Completeness rests on loss evidence only. Returns the evidence and whether this job
/// found any itself, apart from the orchestrator's claim.
fn loss_evidence(claimed: &str, outage: bool, wal_loss: Option<&str>, ledger: &Ledger, inst: Option<&Instrument>) -> (Vec<String>, bool) {
    let mut loss: Vec<String> = Vec::new();
    // `repaired` is a claim of a filled gap, not of a loss: the code's own fill says what it is (materialize_one).
    if claimed != "complete" && claimed != "repaired" {
        loss.push(format!("orchestrator claimed {claimed}"));
    }
    if outage {
        loss.push("broker connection outage during trading (session evidence)".to_string());
    }
    if let Some(wal) = wal_loss {
        loss.push(wal.to_string());
    }
    if ledger.producer_dropped > 0 {
        loss.push(format!("producer dropped {} events", ledger.producer_dropped));
    }
    let volume_gaps = inst.map_or(0, |i| i.quality.volume_gaps);
    if volume_gaps > 0 {
        loss.push(format!("{volume_gaps} volume gaps (prints the cumulative total proves were never delivered)"));
    }
    let detected = wal_loss.is_some() || ledger.producer_dropped > 0 || volume_gaps > 0;
    (loss, detected)
}

/// Whether Market Runtime recorded nothing of an instrument but its subscription (event::COVERAGE_CONTROL): no market data,
/// and no loss record saying some was dropped.
fn subscription_only(events: &[MarketEvent]) -> bool {
    events.iter().all(|e| e.time_quality == COVERAGE_CONTROL)
}

/// An instrument no partition is written for (`subscription_only`), with the completeness its partition would have had.
struct Unseen {
    code: String,
    control_count: usize,
    completeness: &'static str,
    loss: Vec<String>,
}

impl Unseen {
    fn new(job: &Job, code: String, events: &[MarketEvent], wal_loss: Option<&str>) -> Self {
        let name = code.to_uppercase();
        let (loss, _) = loss_evidence(&job.claimed, job.gap_codes.contains(&name), wal_loss, &Ledger::default(), None);
        let completeness = if !loss.is_empty() {
            "gap_detected"
        } else if job.claimed == "repaired" || job.repaired_codes.contains(&name) {
            "repaired"
        } else {
            "complete"
        };
        Self { code: name, control_count: events.len(), completeness, loss }
    }

    fn wire(&self) -> Value {
        json!({"code": self.code, "control_event_count": self.control_count, "completeness": self.completeness, "loss_evidence": self.loss})
    }
}

/// The completeness the code's partition in the store had before this refold (None: no such partition).
fn stored_completeness(job: &Job, logical_code: &str) -> Option<String> {
    let manifest = fs::read(job.key(logical_code).dir(job.store.root()).join("manifest.json")).ok()?;
    let manifest: Value = serde_json::from_slice(&manifest).ok()?;
    manifest["completeness"].as_str().map(str::to_owned)
}

/// Codes written at the same time. Each is folded on its own engine and packed, one core each, while the live market
/// needs the rest: a few, not every core.
const WRITERS: usize = 3;

/// The `write` phase: every code of `codes` materialized, the largest first (so the last one running is a small one),
/// their outcomes in the order given. Err: the first code that failed; the codes already published stay, and the retry
/// writes every code again. `events_found` = the phase's total.
fn write_codes(job: &Job, codes: Vec<(String, Vec<MarketEvent>)>, wal_loss: Option<&str>, events_found: u64,
               progress: &mut Progress) -> Result<Vec<Outcome>, String> {
    let date = job.trading_date.as_str();
    let staging = job.stage()?;
    let staging = &staging;
    progress.start(date, "write", events_found);
    let mut waiting: Vec<_> = codes.into_iter().enumerate().collect();
    let writers = WRITERS.min(waiting.len());
    waiting.sort_by_key(|(_, (_, events))| events.len());
    let (waiting, folded) = (&Mutex::new(waiting), &AtomicU64::new(0));
    let mut done: Vec<(usize, Outcome)> = std::thread::scope(|scope| {
        let (sender, results) = mpsc::channel();
        for _ in 0..writers {
            let sender = sender.clone();
            scope.spawn(move || loop {
                let next = waiting.lock().unwrap_or_else(|e| e.into_inner()).pop();
                let Some((index, (code, events))) = next else { return };
                let outcome = materialize_one(job, staging, events, &code, wal_loss, folded);
                if outcome.is_err() {
                    waiting.lock().unwrap_or_else(|e| e.into_inner()).clear();
                }
                if sender.send(outcome.map(|o| (index, o))).is_err() {
                    return;
                }
            });
        }
        drop(sender);
        let mut done = Vec::new();
        loop {
            match results.recv_timeout(std::time::Duration::from_millis(500)) {
                Ok(outcome) => done.push(outcome?),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok::<_, String>(done),
            }
            progress.tick(date, "write", folded.load(Ordering::Relaxed), events_found);
        }
    })?;
    progress.end(date, "write", events_found);
    done.sort_by_key(|(index, _)| *index);
    Ok(done.into_iter().map(|(_, outcome)| outcome).collect())
}

/// The partition's `state.json`: the fold of its events (`inst`), as every reader of the stored session gets it.
pub(crate) fn state_doc(partition: &Partition, events: &[MarketEvent], inst: Option<&Instrument>) -> Value {
    json!({"schema": STATE_SCHEMA, "fold": "analysis_runtime", "symbol": events[0].symbol, "provider": partition.source,
        "trading_date": partition.trading_date, "session": partition.session,
        "durable_sequence": events.iter().map(|e| e.durable_sequence).max().unwrap_or(0), "state": inst.map(|i| state_of(i, events))})
}

/// Fold and durably write one partition into `staging`, verify it there, then publish it through the store's manager.
/// Never partial on success.
/// `folded` counts the code's events as they are folded.
fn materialize_one(job: &Job, staging: &Staging, events: Vec<MarketEvent>, logical_code: &str, wal_loss: Option<&str>,
                   folded: &AtomicU64) -> Result<Outcome, String> {
    let partition = job.partition(logical_code).map_err(|e| format!("refusing to materialize {}:{}:{logical_code}: {e}", job.source, job.market))?;
    let found = events.len();
    let (events, ledger) = clean(events);
    folded.fetch_add((found - events.len()) as u64, Ordering::Relaxed);
    let mut engine = Engine::new(Calendar::default(), job.rules.clone());
    for part in events.chunks(4096) {
        for e in part {
            engine.apply(e);
        }
        folded.fetch_add(part.len() as u64, Ordering::Relaxed);
    }
    let id = events.first().map(InstrumentId::of).ok_or("no events")?;
    let inst = engine.instruments.get(&id);
    let outage = job.gap_codes.contains(&logical_code.to_uppercase());
    let filled = events.iter().any(|e| e.flags.backfill);
    // Proven whole where the source can prove it (history_gaps.rs): a stock's prints by the exchange's cumulative
    // volume (no hole left, from zero), a futures contract's the same over its quotes, an index's minutes by a quote
    // in every trading minute.
    let proven = job.from_store && if job.market.eq_ignore_ascii_case("STK") {
        inst.is_some_and(|i| i.quality.volume_gaps == 0)
    } else {
        crate::history_gaps::windows(&events, Calendar::bundled()).is_empty()
    };
    let (mut loss, detected) = if job.from_store && (proven || (filled && inst.is_some_and(|i| i.quality.volume_gaps == 0))) {
        // The prints are whole; events the producer said it dropped are then of the lanes the history cannot give
        // back (the book), which `repaired` already states.
        loss_evidence("complete", false, None, &Ledger { producer_dropped: 0, ..ledger.clone() }, inst)
    } else if job.from_store {
        loss_evidence("complete", false, None, &ledger, inst)
    } else {
        loss_evidence(&job.claimed, outage, wal_loss, &ledger, inst)
    };
    if job.unresolved.contains(&logical_code.to_uppercase()) {
        loss.push("the broker's history could not fill every gap".into());
    }
    // What the code was before: its stored partition's (a refold), or the session's claim (Market Runtime's evidence).
    let stored_as = if job.from_store { stored_completeness(job, logical_code) } else { Some(job.claimed.clone()) };
    let completeness = if !loss.is_empty() {
        "gap_detected"
    } else if filled || (!job.from_store && job.repaired_codes.contains(&logical_code.to_uppercase())) {
        "repaired"
    } else if proven && stored_as.as_deref() != Some("complete") {
        // Its prints are whole but the partition lost input (a restart, a dropped event): the book of that span is
        // gone for good.
        "repaired"
    } else {
        match stored_as.as_deref() {
            Some("complete") | None => "complete",
            Some("repaired") => "repaired",
            Some(_) => "gap_detected",
        }
    };

    let key = job.key(logical_code);
    let partition_dir = staging.partition_dir(&key);
    fs::create_dir_all(&partition_dir).map_err(|e| format!("mkdir {}: {e}", partition_dir.display()))?;

    let write_failed = |e: &dyn std::fmt::Display| format!("write {} of {logical_code}: {e}", partition_events::PACKED);
    let mut writer = partition_events::Writer::create(&partition_dir).map_err(|e| write_failed(&e))?;
    for e in &events {
        serde_json::to_writer(&mut writer, e).map_err(|e| write_failed(&e))?;
        writer.write_all(b"\n").map_err(|e| write_failed(&e))?;
    }
    let written = writer.finish().map_err(|e| write_failed(&e))?;

    let (source, session) = (partition.source.as_str(), partition.session.as_str());
    let symbol = events[0].symbol.clone();
    let state = state_doc(&partition, &events, inst);
    atomic_write(&partition_dir.join("state.json"), &serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?)
        .map_err(|e| format!("write state.json: {e}"))?;

    let generated_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let manifest = json!({
        "schema": "historical-materialization-v2", "fold": "analysis_runtime",
        "source": source, "market": job.market.to_uppercase(), "logical_code": logical_code.to_uppercase(), "symbol": symbol,
        "trading_date": job.trading_date, "session": session, "generated_at_epoch": generated_at,
        "event_count": events.len(), "duplicate_count": ledger.duplicates, "resent_print_count": ledger.resent_prints, "out_of_order_count": ledger.out_of_order,
        "producer_dropped_count": ledger.producer_dropped, "volume_gaps": inst.map_or(0, |i| i.quality.volume_gaps),
        "lane_report": lane_report(&events), "claimed_completeness": job.claimed,
        "rust_detected_gap": detected, "loss_evidence": loss, "completeness": completeness,
        "has_final_state": inst.is_some(),
        "first_exchange_ts_ns": events.first().map(|e| e.exchange_ts_ns), "last_exchange_ts_ns": events.last().map(|e| e.exchange_ts_ns),
        "content_hash_fnv1a64": written.content_hash, "events_bytes": written.bytes, "outcome": "succeeded_with_data",
    });
    atomic_write(&partition_dir.join("manifest.json"), &serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?)
        .map_err(|e| format!("write manifest.json: {e}"))?;
    // Read back before it counts: what unpacks is what the manifest commits to, hash and count.
    partition_events::read(&partition_dir, |_, _| Ok(())).map_err(|e: String| format!("post-write verification failed for {symbol}: {e}"))?;
    let store_dir = match job.store.publish(staging, &key)? {
        Published::Stored(dir) => Some(dir),
        Published::Expired => None,
    };
    // The session's daily summary is training context of its own, kept whatever the raw history's retention.
    let summary = daily_summary::summarized(&job.source, &job.market).then(|| daily_summary::code_entry(&job.market, &events, completeness,
        Some(inst.map_or(0, |i| i.quality.volume_gaps)), &job.rules));
    let baseline = crate::baseline_publish::scope(&job.source, &job.market, &job.session)
        .then(|| inst.map(crate::baseline_publish::code_minutes).unwrap_or_default());
    let control_count = events.iter().filter(|e| e.time_quality == COVERAGE_CONTROL || e.time_quality == LOSS_CONTROL).count();
    let backfill_count = events.iter().filter(|e| e.flags.backfill && e.time_quality != COVERAGE_CONTROL && e.time_quality != LOSS_CONTROL).count();
    // The session's K bars, like the summary, are kept whatever the raw history's retention.
    let kbar_day = job.kbars.as_ref().and(inst).map(|i| kbar_store::session_day(i, Calendar::bundled()));
    Ok(Outcome { code: logical_code.to_uppercase(), summary, kbar_day, baseline, event_count: events.len(), control_count, backfill_count,
                 completeness, loss, store_dir })
}

/// The session's K bars into each code's file, after its partitions are written. A failure fails the job (retried), so a
/// session is never reported materialized without them.
fn publish_kbars(job: &Job, outcomes: &[&mut Outcome]) -> Result<usize, String> {
    let Some(store) = &job.kbars else { return Ok(0) };
    let days: Vec<(String, kbar_store::SessionDay)> = outcomes.iter().filter_map(|o| Some((o.code.clone(), o.kbar_day.clone()?))).collect();
    let id = kbar_store::SessionId { source: &job.source, market: &job.market, session: &job.session, trading_date: &job.trading_date };
    store.publish(&id, &days)
}

/// The close of a session also ages every K-bar file to the retention in force (a product no longer subscribed has to
/// age too). The session is already whole: a retention that cannot be read is reported in the result, not a failed job.
fn age_kbars(job: &Job) -> Value {
    match job.kbars.as_ref().map(kbar_store::Store::compact_all) {
        None => Value::Null,
        Some(Ok(changed)) => json!({"ok": true, "files_folded": changed}),
        Some(Err(error)) => {
            eprintln!("[materialize] aging the K-bar store: {error}");
            json!({"ok": false, "error": error})
        }
    }
}

/// One code's line in the result: where its partition is, or that retention dropped it.
fn code_result(o: &Outcome) -> Value {
    json!({"code": o.code, "event_count": o.event_count, "market_event_count": o.event_count - o.control_count,
        "control_event_count": o.control_count, "backfill_event_count": o.backfill_count, "completeness": o.completeness, "loss_evidence": o.loss,
        "published": o.store_dir.is_some(), "store_dir": o.store_dir.as_ref().map(|d| d.to_string_lossy().into_owned()),
        "manifest_path": o.manifest_path().map(|p| p.to_string_lossy().into_owned())})
}

/// `--code *`: every instrument of the session found in the WAL, less the ones it does not keep (`not_kept`).
fn run_wildcard(job: &Job, input: SessionInput, not_kept: Vec<String>, progress: &mut Progress) -> Result<Value, String> {
    if input.by_symbol.is_empty() {
        return Ok(json!({"ok": false, "status": "no_matching_input", "outcome": "no_matching_input", "mode": "wildcard",
            "source": job.source, "market": job.market, "trading_date": job.trading_date, "session": job.session,
            "codes_not_kept": not_kept.len(),
            "error": format!("no WAL events kept for {}:{} {} {} ({} instruments not kept)", job.source, job.market,
                             job.trading_date, job.session, not_kept.len())}));
    }
    let mut codes = Vec::new();
    let mut worst = "complete";
    let mut skipped_invalid_codes: Vec<String> = Vec::new();
    let mut unseen: Vec<Unseen> = Vec::new();
    let date = job.trading_date.as_str();
    for (symbol, events) in input.by_symbol {
        let logical_code = symbol.splitn(3, ':').nth(2).unwrap_or(&symbol).to_owned();
        // A WAL code that is no valid path component is reported, not written (and not fatal for the rest).
        if job.partition(&logical_code).is_err() {
            skipped_invalid_codes.push(symbol);
            worst = "gap_detected";
            continue;
        }
        if !job.from_store && subscription_only(&events) {
            unseen.push(Unseen::new(job, logical_code, &events, input.wal_loss.as_deref()));
            continue;
        }
        codes.push((logical_code, events));
    }
    let no_market_data: Vec<Value> = unseen.iter().map(Unseen::wire).collect();
    if codes.is_empty() && !unseen.is_empty() {
        return Ok(json!({"ok": false, "status": "no_matching_input", "outcome": "no_matching_input", "mode": "wildcard",
            "source": job.source, "market": job.market, "trading_date": job.trading_date, "session": job.session,
            "codes_not_kept": not_kept.len(), "codes_no_market_data": unseen.len(), "no_market_data": no_market_data,
            "error": format!("no market data for {}:{} {} {}: {} instruments were subscribed and sent none", job.source, job.market,
                             job.trading_date, job.session, unseen.len())}));
    }
    // Counted in events, not codes: codes differ in size by orders of magnitude, events are the work (as in `read`).
    let events_found: u64 = codes.iter().map(|(_, events)| events.len() as u64).sum();
    let mut outcomes = write_codes(job, codes, input.wal_loss.as_deref(), events_found, progress)?;
    if outcomes.iter().any(|o| o.completeness != "complete") || unseen.iter().any(|u| u.completeness != "complete") {
        worst = "gap_detected";
    }
    let codes: Vec<Value> = outcomes.iter().map(code_result).collect();
    let expired = outcomes.iter().filter(|o| o.store_dir.is_none()).count();
    // The whole session's daily summary, after every partition is written and verified. A failure here fails the job
    // (retried), so a session is never reported materialized without its summary.
    let mut summary_path = Value::Null;
    if let (Some(dir), true) = (&job.daily_summary_dir, daily_summary::summarized(&job.source, &job.market)) {
        let entries: Map<String, Value> = outcomes.iter().filter_map(|o| Some((o.code.clone(), o.summary.clone()?))).collect();
        let names = unseen.iter().map(|u| (u.code.clone(), json!(u.completeness))).collect();
        let doc = daily_summary::session_doc(&job.source, &job.market, &job.trading_date, &job.session, entries, names);
        progress.start(date, "summary", 1);
        let publisher = daily_summary::Publisher::new(dir);
        let path = if job.from_store { publisher.publish_refolded(doc)? } else { publisher.publish_materialized(&doc)? };
        summary_path = json!(path.to_string_lossy());
        progress.end(date, "summary", 1);
    }
    // The session's 量變 baseline, from the same fold: a failure fails the job (retried) like the summary's.
    let mut baseline = Value::Null;
    if let (Some(root), true) = (&job.volume_baseline_root, crate::baseline_publish::scope(&job.source, &job.market, &job.session)) {
        let items = outcomes.iter().filter_map(|o| Some((o.code.clone(), o.baseline.clone()?))).collect();
        baseline = crate::baseline_publish::publish(&crate::baseline_publish::dir(root, &job.source), date, items)?;
    }
    let kbar_files = publish_kbars(job, &outcomes.iter_mut().collect::<Vec<_>>())?;
    let kbar_aging = age_kbars(job);
    let sum = |count: fn(&Outcome) -> usize| outcomes.iter().map(count).sum::<usize>();
    Ok(json!({"ok": true, "status": "materialized", "outcome": "succeeded_with_data", "mode": "wildcard", "daily_summary": summary_path,
        "kbar_files": kbar_files, "kbar_aging": kbar_aging, "volume_baseline": baseline, "codes_materialized": codes.len(), "codes_expired": expired, "codes_not_kept": not_kept.len(),
        "codes_no_market_data": unseen.len(), "no_market_data": no_market_data, "total_event_count": sum(|o| o.event_count),
        // What the 收盤整理 card counts: the market events (Market Runtime's accepted, plus what a fill added).
        "market_event_count": sum(|o| o.event_count - o.control_count), "control_event_count": sum(|o| o.control_count),
        "backfill_event_count": sum(|o| o.backfill_count),
        "completeness": worst, "codes": codes, "skipped_invalid_codes": skipped_invalid_codes, "wal_integrity": input.wal_integrity}))
}

/// One named code.
fn run_single(job: &Job, mut input: SessionInput, progress: &mut Progress) -> Result<Value, String> {
    let logical_code = job.logical_code.clone().unwrap_or_else(|| job.code.clone());
    let symbol = format!("{}{}", job.symbol_prefix(), job.code.to_uppercase());
    let Some(events) = input.by_symbol.remove(&symbol) else {
        return Ok(json!({"ok": false, "status": "no_matching_input", "outcome": "no_matching_input", "mode": "single",
            "source": job.source, "market": job.market, "code": job.code, "trading_date": job.trading_date, "session": job.session,
            "error": format!("no WAL events for {symbol} {} {}", job.trading_date, job.session)}));
    };
    if !job.from_store && subscription_only(&events) {
        let unseen = Unseen::new(job, logical_code, &events, input.wal_loss.as_deref());
        return Ok(json!({"ok": false, "status": "no_matching_input", "outcome": "no_matching_input", "mode": "single",
            "source": job.source, "market": job.market, "code": job.code, "trading_date": job.trading_date, "session": job.session,
            "codes_no_market_data": 1, "no_market_data": [unseen.wire()],
            "error": format!("no market data for {symbol} {} {}: it was subscribed and sent none", job.trading_date, job.session)}));
    }
    let events_found = events.len() as u64;
    let mut outcome = write_codes(job, vec![(logical_code, events)], input.wal_loss.as_deref(), events_found, progress)?
        .pop().ok_or("no outcome")?;
    publish_kbars(job, &[&mut outcome])?;
    let mut result = code_result(&outcome);
    let line = result.as_object_mut().expect("a code result is an object");
    line.remove("code");
    for (key, value) in [("ok", json!(true)), ("status", json!("materialized")), ("outcome", json!("succeeded_with_data")),
                         ("mode", json!("single")), ("wal_integrity", input.wal_integrity)] {
        line.insert(key.to_owned(), value);
    }
    Ok(result)
}

/// The job. Ok = one JSON result line (a refusal included); Err = a transient failure the orchestrator retries.
/// `progress` gets the phase lines (see the module documentation).
pub fn run(flags: &Flags, rules: RuleSet, progress: &mut Progress) -> Result<Value, String> {
    let job = match Job::parse(flags, rules) {
        Ok(job) => job,
        Err(refusal) => return Ok(refusal),
    };
    let mut input = if job.from_store { read_store(&job)? } else { read_session(&job, progress)? };
    let not_kept = job.drop_not_kept(&mut input.by_symbol);
    if job.wildcard() { run_wildcard(&job, input, not_kept, progress) } else { run_single(&job, input, progress) }
}

#[cfg(test)]
mod kept_tests {
    use super::*;

    #[test]
    fn a_shioaji_session_keeps_the_listed_and_traded_stocks_and_no_odd_lot() {
        // decisions.md 哪些行情會留在本地 (user 11-13): every stock of the day is in the WAL; the close keeps the ones on
        // the background list and the ones a ledger traded.
        let root = std::env::temp_dir().join(format!("b-kept-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let config = root.join("config");
        assert_eq!(kept_stocks(&config, None).unwrap().0, BTreeSet::new(), "no list saved: no stock kept");
        let dir = config.join("background");
        fs::create_dir_all(dir.join("revisions")).unwrap();
        fs::write(dir.join("pointer.json"), r#"{"active":1}"#).unwrap();
        fs::write(dir.join("revisions").join("r000001.json"), r#"{"revision":1,"values":{"items":[
            {"source":"shioaji","market":"STK","code":"2330","kinds":["trade","orderbook"],"owners":["watchlist"]},
            {"source":"shioaji","market":"IDX","code":"TAIEX","kinds":["quote"],"owners":["market_context"]},
            {"source":"futu","market":"US","code":"US.TSLA","kinds":["quote"],"owners":["watchlist"]}]}}"#).unwrap();
        let traded = root.join("traded");
        fs::create_dir_all(&traded).unwrap();
        fs::write(traded.join("paper.json"), json!({"schema": market_runtime::storage::TRADED_CODES_SCHEMA,
            "codes": {"shioaji": {"STK": ["2303"]}}}).to_string()).unwrap();
        let (kept, error) = kept_stocks(&config, Some(&traded)).unwrap();
        assert!(error.is_none());
        assert_eq!(kept, ["2303", "2330"].iter().map(|c| c.to_string()).collect::<BTreeSet<_>>());
        fs::write(dir.join("revisions").join("r000001.json"), "{").unwrap();
        assert!(kept_stocks(&config, None).is_err(), "a list that cannot be read fails the job, never a guess");

        let args = ["--out-dir", root.join("out").to_str().unwrap(), "--data-dir", root.to_str().unwrap(),
            "--source", "shioaji", "--market", "STK", "--code", "*", "--trading-date", "2026-11-13", "--session", "DAY"].map(String::from);
        let flags = Flags::parse(&args, &["--out-dir", "--data-dir", "--source", "--market", "--code", "--trading-date", "--session"], &[], false).unwrap();
        let mut job = Job::parse(&flags, RuleSet::default()).unwrap();
        job.kept_stocks = Some(kept);
        let mut by_symbol: BTreeMap<String, Vec<MarketEvent>> = ["shioaji:STK:2330", "shioaji:STK:2303", "shioaji:STK:2454"]
            .iter().map(|s| (s.to_string(), Vec::new())).collect();
        assert_eq!(job.drop_not_kept(&mut by_symbol), vec!["2454".to_string()]);
        assert_eq!(by_symbol.len(), 2);
        job.market = "FUT".into();
        let mut futures: BTreeMap<String, Vec<MarketEvent>> = ["shioaji:FUT:TXF202612", "shioaji:FUT:CDF202612", "shioaji:FUT:MXF202612"]
            .iter().map(|s| (s.to_string(), Vec::new())).collect();
        assert_eq!(job.drop_not_kept(&mut futures), vec!["CDF202612".to_string()], "a stock future never stays");
        let _ = fs::remove_dir_all(&root);
    }
}
