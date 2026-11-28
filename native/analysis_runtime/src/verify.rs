//! `analysis_runtime --verify-partitions <dir>...`: whether each materialized partition's events.jsonl is still the
//! content its manifest describes. The materializer (materialize.rs) is the writer of both files, so this is the one
//! place their agreement is checked; the Python history store asks it (historical_store.py) instead of keeping a second
//! implementation of the hash and the event schema.
//!
//! A partition is intact when its manifest names a content hash and an event count, the raw bytes of events.jsonl
//! hash to that FNV-1a 64, the non-blank lines are that many, and every one of them is a current market event (an
//! older-format line counts as bad, as replay and the dataset builder refuse it). Anything else
//! is reported as the partition's problem; a reader treats it as a gap, never as complete data.

use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use market_runtime::event::MarketEvent;
use serde_json::{json, Value};

use market_runtime::replay::{check_committed, read_lines, Committed};

/// Reads the events.jsonl of the partition in `dir` once: each non-blank line goes to `each` with its 1-based line
/// number (blank lines counted), and the bytes are checked against the partition's manifest (replay::read_lines and
/// check_committed, the rule replay applies). Err: the file cannot be read, the first error `each` returns, or the
/// manifest does not vouch for the bytes (NOT_COMMITTED, CORRUPT: truncated, extended or changed). The one reader of
/// a materialized partition in Rust B.
pub fn read_partition(dir: &Path, each: impl FnMut(u64, &[u8]) -> Result<(), String>) -> Result<Committed, String> {
    let path = dir.join("events.jsonl");
    let file = File::open(&path).map_err(|e| format!("NOT_AVAILABLE: {}: {e}", path.display()))?;
    let (lines, hash) = read_lines(BufReader::with_capacity(1 << 20, file), |e| format!("NOT_AVAILABLE: {}: {e}", path.display()), each)?;
    check_committed(&path, lines, hash).map_err(|e| format!("{}: {e}", path.display()))
}

/// The events of the committed partition in `dir`, in file order. Err: what `read_partition` refuses, or a line that
/// is no current market event (an older format included).
pub fn committed_events(dir: &Path) -> Result<Vec<MarketEvent>, String> {
    let mut events = Vec::new();
    read_partition(dir, |number, line| {
        let event = MarketEvent::decode_slice(line)
            .map_err(|e| format!("{} line {number} is undecodable: {}", dir.join("events.jsonl").display(), e.reason()))?;
        events.push(event);
        Ok(())
    })?;
    Ok(events)
}

/// The verdict on one partition directory: `problem` is "" when intact.
pub fn partition(dir: &Path) -> Value {
    let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (mut lines, mut bad) = (0u64, 0u64);
    let read = read_partition(dir, |_, line| {
        lines += 1;
        if MarketEvent::decode_slice(line).is_err() {
            bad += 1;
        }
        Ok(())
    });
    let problem = match read {
        _ if bad > 0 => format!("{bad} undecodable lines in events.jsonl of {name}"),
        Ok(_) => String::new(),
        Err(error) => error,
    };
    json!({"dir": dir.display().to_string(), "problem": problem, "lines": lines, "bad": bad})
}

pub fn run(dirs: &[&str]) -> Value {
    json!({"ok": true, "partitions": dirs.iter().map(|dir| partition(Path::new(dir))).collect::<Vec<_>>()})
}

#[cfg(test)]
mod tests {
    use super::*;

    const EVENT: &str = r#"{"schema_version":2,"event_id":"e1","durable_sequence":1,"symbol":"shioaji:STK:2330","provider":"shioaji","market":"STK","code":"2330","session":"DAY","trading_date":"2026-10-08","generation":1,"sequence":1,"exchange_ts_ns":1,"time_quality":"coverage_control","payload":{"kind":"source_status","state":"subscribed","detail":""}}"#;

    fn write(dir: &Path, events: &str, manifest: Value) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("events.jsonl"), events).unwrap();
        std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    }

    fn hash(text: &str) -> String {
        market_runtime::replay::fnv1a64(text.as_bytes())
    }

    #[test]
    fn intact_damaged_and_unproven_partitions() {
        let root = std::env::temp_dir().join(format!("verify_partition_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let good = format!("{EVENT}\n{EVENT}\n");
        let dir = root.join("good");
        write(&dir, &good, json!({"event_count": 2, "content_hash_fnv1a64": hash(&good)}));
        assert_eq!(partition(&dir)["problem"], "");

        // One valid event changed into another valid event: same line count, only the hash can tell.
        let changed = good.replacen("\"sequence\":1", "\"sequence\":7", 1);
        let dir = root.join("changed");
        write(&dir, &changed, json!({"event_count": 2, "content_hash_fnv1a64": hash(&good)}));
        assert!(partition(&dir)["problem"].as_str().unwrap().contains("CORRUPT: content hash"));

        // JSON that is not a market event is damage, even under a matching hash.
        let foreign = format!("{EVENT}\n{{\"durable_sequence\":3}}\n");
        let dir = root.join("foreign");
        write(&dir, &foreign, json!({"event_count": 2, "content_hash_fnv1a64": hash(&foreign)}));
        assert!(partition(&dir)["problem"].as_str().unwrap().contains("1 undecodable"));

        // An older-format line (a source_status that is not a coverage/loss record) is refused like replay refuses it.
        let old = format!("{EVENT}\n{}\n", EVENT.replace("\"time_quality\":\"coverage_control\",", ""));
        let dir = root.join("old_format");
        write(&dir, &old, json!({"event_count": 2, "content_hash_fnv1a64": hash(&old)}));
        assert!(partition(&dir)["problem"].as_str().unwrap().contains("1 undecodable"));

        let dir = root.join("unhashed");
        write(&dir, &good, json!({"event_count": 2}));
        assert!(partition(&dir)["problem"].as_str().unwrap().contains("manifest None"));

        let dir = root.join("short");
        write(&dir, &format!("{EVENT}\n"), json!({"event_count": 2, "content_hash_fnv1a64": hash(&good)}));
        assert!(partition(&dir)["problem"].as_str().unwrap().contains("CORRUPT: 1 lines, manifest event_count Some(2)"));

        assert!(partition(&root.join("missing"))["problem"].as_str().unwrap().contains("NOT_AVAILABLE"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
