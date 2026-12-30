//! `analysis_runtime --pack-history --historical-root <root>`: puts packed events (market_runtime partition_events.rs)
//! beside every stored partition that still has only the plain `events.jsonl`, one trading date after another. The
//! materializer packs what it writes; this is for the dates written before it did, and changes nothing else of them:
//!
//! * the plain file and the manifest stay as they are -- removing the plain files is another decision, not this job's;
//! * a packed file is written in the store's staging folder, read back against the partition's own manifest (hash and
//!   count of what unpacks), and only then moved beside the plain one, under the store lock (historical_store.rs);
//! * a partition whose plain file is not what its manifest commits to is a problem of the result, never packed.
//!
//! Stopped at any point -- killed too -- it goes on where it was when run again: a partition with a packed file is
//! done. `--date` (repeatable), `--source` and `--market` narrow what it looks at; `--threads` (1 to 4, 2 without it)
//! is how many partitions are packed at a time.
//!
//! `--check` packs nothing: it reads every packed file back against its manifest and says how many bytes of plain files
//! have a sound packed one beside them (`plain_bytes`).
//!
//! `--refold` folds the stored partitions again and replaces the `state.json` that is no longer what the fold gives (a
//! field added to it, a rule corrected since): the events and the manifest stay as they are, so what is stored of the
//! day is the same. With `--check` it only says which ones would change.
//!
//! `--from <root>` takes in partitions kept outside the store (the same folders below it, events and manifest): one the
//! store does not hold is folded for its `state.json` as the materializer folds it and published through the store's
//! manager, its content the same; one the store holds is left to the store.
//!
//! The result line lists each date, what was done and the problems. Progress goes to stderr with the export's lines
//! (dataset.rs `Progress`): phase `pack`, `check`, `refold` or `take_in`, counted in bytes of the files read.

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use market_runtime::calendar::Calendar;
use market_runtime::event::MarketEvent;
use market_runtime::fsutil::{atomic_write, list_dir};
use market_runtime::historical_store::{is_hidden, PartitionKey, Published, Staging, Store, StoreConfig};
use market_runtime::partition_events::{self, PACKED, PLAIN};
use market_runtime::replay::{committed_hash, Partition};
use serde_json::{json, Value};

use crate::accum::InstrumentId;
use crate::dataset::Progress;
use crate::engine::Engine;
use crate::rules::RuleSet;

pub const MAX_THREADS: usize = 4;

#[derive(Debug)]
pub struct Options {
    pub root: PathBuf,
    /// `--from`: the folder partitions are taken in from.
    pub from: Option<PathBuf>,
    pub check: bool,
    pub refold: bool,
    pub threads: usize,
    /// Empty: every one.
    pub sources: Vec<String>,
    pub markets: Vec<String>,
    pub dates: Vec<String>,
}

impl Options {
    fn phase(&self) -> &'static str {
        if self.from.is_some() { "take_in" } else if self.refold { "refold" } else if self.check { "check" } else { "pack" }
    }
}

struct Item {
    key: PartitionKey,
    dir: PathBuf,
    /// The bytes of the file that is read.
    size: u64,
}

/// What was done with one partition.
#[derive(Default)]
struct Done {
    packed: u64,
    already: u64,
    taken_in: u64,
    refolded: u64,
    plain_bytes: u64,
    packed_bytes: u64,
}

fn at(path: &Path, e: impl std::fmt::Display) -> String {
    format!("{}: {e}", path.display())
}

fn size_of(path: &Path) -> Result<u64, String> {
    match fs::metadata(path) {
        Ok(meta) => Ok(meta.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(at(path, e)),
    }
}

/// The folders under `dir` named `<name>=<value>`, by value; `wanted` empty = all.
fn named(dir: &Path, name: &str, wanted: &[String]) -> Result<Vec<(String, PathBuf)>, String> {
    let entries = list_dir(dir).map_err(|e| at(dir, e))?;
    Ok(entries.into_iter().filter(|p| p.is_dir()).filter_map(|path| {
        let value = path.file_name()?.to_str()?.strip_prefix(name)?.strip_prefix('=')?.to_owned();
        (wanted.is_empty() || wanted.iter().any(|w| w.eq_ignore_ascii_case(&value))).then_some((value, path))
    }).collect())
}

/// The date folders to go through, oldest date first: (date, source, market, folder).
fn date_dirs(root: &Path, options: &Options) -> Result<Vec<(String, String, String, PathBuf)>, String> {
    let mut found = Vec::new();
    for (source, dir) in named(root, "source", &options.sources)? {
        for (market, dir) in named(&dir, "market", &options.markets)? {
            for (date, dir) in named(&dir, "trading_date", &options.dates)? {
                found.push((date, source.clone(), market.clone(), dir));
            }
        }
    }
    found.sort();
    Ok(found)
}

/// The partitions of one date folder. A folder with no events or no manifest is no partition (historical_totals.rs
/// reports it where the store is indexed).
fn items_of(source: &str, market: &str, date: &str, dir: &Path) -> Result<Vec<Item>, String> {
    let mut items = Vec::new();
    for (session, session_dir) in named(dir, "session", &[])? {
        for dir in list_dir(&session_dir).map_err(|e| at(&session_dir, e))?.into_iter().filter(|p| p.is_dir() && !is_hidden(p)) {
            let Some(events) = partition_events::file_in(&dir).map_err(|e| at(&dir, e))? else { continue };
            if !dir.join("manifest.json").is_file() {
                continue;
            }
            let code = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            items.push(Item { key: PartitionKey::new(source, market, date, &session, &code), size: size_of(&events)?, dir });
        }
    }
    Ok(items)
}

/// A file read with its bytes counted as they go.
struct Counted<'a> {
    file: File,
    read: &'a AtomicU64,
}

impl Read for Counted<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        self.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// The packed file of the partition folder `from` written to `to` (a staging folder) beside a copy of its manifest, and
/// read back against it. Its content hash.
fn stage_packed(from: &Path, to: &Path, read: &AtomicU64) -> Result<String, String> {
    fs::create_dir_all(to).map_err(|e| at(to, e))?;
    let manifest = from.join("manifest.json");
    fs::copy(&manifest, to.join("manifest.json")).map_err(|e| at(&manifest, e))?;
    let source = partition_events::file_in(from).map_err(|e| at(from, e))?.ok_or_else(|| at(from, "no recorded events"))?;
    let mut file = Counted { file: File::open(&source).map_err(|e| at(&source, e))?, read };
    let mut buf = vec![0u8; 1 << 20];
    let mut copy = |out: &mut dyn Write| -> io::Result<()> {
        loop {
            match file.read(&mut buf)? {
                0 => return Ok(()),
                n => out.write_all(&buf[..n])?,
            }
        }
    };
    if source.ends_with(PACKED) {
        let target = to.join(PACKED);
        File::create(&target).and_then(|mut out| copy(&mut out).and_then(|_| out.sync_all())).map_err(|e| at(&target, e))?;
    } else {
        let mut writer = partition_events::Writer::create(to).map_err(|e| at(to, e))?;
        copy(&mut writer).map_err(|e| at(&source, e))?;
        writer.finish().map_err(|e| at(to, e))?;
    }
    // Hash and count of what unpacks, against the partition's own manifest: a plain file that is not what the manifest
    // commits to is found here too.
    partition_events::read(to, |_, _| Ok::<(), String>(())).map(|committed| committed.content_hash)
}

fn pack(store: &Store, staging: &Staging, item: &Item, read: &AtomicU64) -> Result<Done, String> {
    let sizes = |done: Done| Ok::<_, String>(Done { plain_bytes: size_of(&item.dir.join(PLAIN))?, packed_bytes: size_of(&item.dir.join(PACKED))?, ..done });
    if item.dir.join(PACKED).is_file() {
        read.fetch_add(item.size, Ordering::Relaxed);
        return sizes(Done { already: 1, ..Done::default() });
    }
    let staged = staging.partition_dir(&item.key);
    let hash = stage_packed(&item.dir, &staged, read)?;
    store.add_packed(staging, &item.key, &hash)?;
    // What add_packed left in staging: the manifest's copy.
    fs::remove_dir_all(&staged).map_err(|e| at(&staged, e))?;
    sizes(Done { packed: 1, ..Done::default() })
}

fn check(item: &Item, read: &AtomicU64) -> Result<Done, String> {
    if !item.dir.join(PACKED).is_file() {
        return Err("not packed yet".into());
    }
    partition_events::read(&item.dir, |_, _| Ok::<(), String>(()))?;
    read.fetch_add(item.size, Ordering::Relaxed);
    Ok(Done { already: 1, plain_bytes: size_of(&item.dir.join(PLAIN))?, packed_bytes: item.size, ..Done::default() })
}

/// The `state.json` of a partition's events, as the materializer folds it.
fn folded(key: &PartitionKey, events: &[MarketEvent]) -> Result<Value, String> {
    let id = events.first().map(InstrumentId::of).ok_or("no events")?;
    // The flow rules only decide which prints are large orders, which `state.json` does not hold.
    let mut engine = Engine::new(Calendar::default(), RuleSet::default());
    for event in events {
        engine.apply(event);
    }
    let partition = Partition::new(&key.source, &key.market, &key.code, &key.trading_date, &key.session)?;
    Ok(crate::materialize::state_doc(&partition, events, engine.instruments.get(&id)))
}

fn refold(store: &Store, item: &Item, check: bool, read: &AtomicU64) -> Result<Done, String> {
    let (events, committed) = crate::verify::committed_partition(&item.dir)?;
    let state = folded(&item.key, &events)?;
    read.fetch_add(item.size, Ordering::Relaxed);
    let path = item.dir.join("state.json");
    let stored = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok(), // not an error: a state that is no JSON is not what the fold gives
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(at(&path, e)),
    };
    if stored.as_ref() == Some(&state) {
        return Ok(Done { already: 1, ..Done::default() });
    }
    if !check {
        store.replace_state(&item.key, &committed.content_hash, &serde_json::to_vec_pretty(&state).map_err(|e| at(&path, e))?)?;
    }
    Ok(Done { refolded: 1, ..Done::default() })
}

fn take_in(store: &Store, staging: &Staging, item: &Item, read: &AtomicU64) -> Result<Done, String> {
    let stored = item.key.dir(store.root());
    if stored.join("manifest.json").is_file() {
        read.fetch_add(item.size, Ordering::Relaxed);
        let (theirs, ours) = (committed_hash(&item.dir)?, committed_hash(&stored)?);
        return if theirs == ours {
            Ok(Done { already: 1, ..Done::default() })
        } else {
            Err(format!("the store holds this partition with other content ({ours}, here {theirs}): left as it is"))
        };
    }
    let staged = staging.partition_dir(&item.key);
    stage_packed(&item.dir, &staged, read)?;
    let key = &item.key;
    let state = folded(key, &crate::verify::committed_events(&staged)?)?;
    let path = staged.join("state.json");
    atomic_write(&path, &serde_json::to_vec_pretty(&state).map_err(|e| at(&path, e))?).map_err(|e| at(&path, e))?;
    let packed_bytes = size_of(&staged.join(PACKED))?;
    match store.publish(staging, key)? {
        Published::Stored(_) => Ok(Done { taken_in: 1, packed_bytes, ..Done::default() }),
        Published::Expired => Err("the storage retention keeps no such partition: not taken in".into()),
    }
}

/// `items` through `threads` threads, the largest first; each one's outcome.
fn work(options: &Options, store: &Store, staging: Option<&Staging>, date: &str, items: Vec<Item>,
        progress: &mut Progress) -> Vec<(Item, Result<Done, String>)> {
    let total: u64 = items.iter().map(|i| i.size).sum();
    progress.start(date, options.phase(), total);
    let mut waiting = items;
    waiting.sort_by_key(|i| i.size);
    let threads = options.threads.min(waiting.len());
    let (waiting, read) = (&Mutex::new(waiting), &AtomicU64::new(0));
    let done = std::thread::scope(|scope| {
        let (sender, results) = mpsc::channel();
        for _ in 0..threads {
            let sender = sender.clone();
            scope.spawn(move || loop {
                let next = waiting.lock().unwrap_or_else(|e| e.into_inner()).pop();
                let Some(item) = next else { return };
                let outcome = match staging {
                    _ if options.refold => refold(store, &item, options.check, read),
                    Some(staging) if options.from.is_some() => take_in(store, staging, &item, read),
                    Some(staging) => pack(store, staging, &item, read),
                    None => check(&item, read),
                };
                if sender.send((item, outcome)).is_err() {
                    return;
                }
            });
        }
        drop(sender);
        let mut done = Vec::new();
        loop {
            match results.recv_timeout(Duration::from_millis(500)) {
                Ok(outcome) => done.push(outcome),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return done,
            }
            progress.tick(date, options.phase(), read.load(Ordering::Relaxed), total);
        }
    });
    progress.end(date, options.phase(), total);
    done
}

/// The job (see the module documentation). Err: it could not start or list what there is; a problem of one partition is
/// in the result, whose `ok` is then false.
pub fn run(options: &Options, progress: &mut Progress) -> Result<Value, String> {
    if !options.root.is_dir() {
        return Err(at(&options.root, "no such historical store"));
    }
    let from = options.from.as_ref().unwrap_or(&options.root);
    if !from.is_dir() {
        return Err(at(from, "no such folder"));
    }
    // No retention inputs: what the store keeps is judged by its manager's next prune, by the settings in force then.
    let store = Store::new(StoreConfig { root: options.root.clone(), cutoffs: None, config_root: None, traded_codes_dir: None });
    let staging = if options.check || options.refold { None } else { Some(store.stage().map_err(|e| at(&options.root, e))?) };
    let (mut dates, mut problems) = (Vec::new(), Vec::new());
    let mut all = Done::default();
    for (date, source, market, dir) in date_dirs(from, options)? {
        let started = Instant::now();
        let items = items_of(&source, &market, &date, &dir)?;
        let partitions = items.len();
        let mut sum = Done::default();
        for (item, outcome) in work(options, &store, staging.as_ref(), &date, items, progress) {
            match outcome {
                Ok(done) => {
                    for total in [&mut sum, &mut all] {
                        total.packed += done.packed;
                        total.already += done.already;
                        total.taken_in += done.taken_in;
                        total.refolded += done.refolded;
                        total.plain_bytes += done.plain_bytes;
                        total.packed_bytes += done.packed_bytes;
                    }
                }
                Err(error) => {
                    eprintln!("[pack_history] {}: {error}", item.dir.display());
                    problems.push(json!({"partition": item.dir.to_string_lossy(), "error": error}));
                }
            }
        }
        dates.push(json!({"source": source, "market": market, "trading_date": date, "partitions": partitions, "packed": sum.packed,
            "already_packed": sum.already, "taken_in": sum.taken_in, "refolded": sum.refolded, "plain_bytes": sum.plain_bytes, "packed_bytes": sum.packed_bytes,
            "elapsed_ms": started.elapsed().as_millis() as u64}));
    }
    Ok(json!({"ok": problems.is_empty(), "mode": options.phase(), "packed": all.packed, "already_packed": all.already, "taken_in": all.taken_in, "refolded": all.refolded,
        "plain_bytes": all.plain_bytes, "packed_bytes": all.packed_bytes, "dates": dates, "problems": problems}))
}
