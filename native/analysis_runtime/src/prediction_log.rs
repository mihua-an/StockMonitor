//! What the model said of every stock, once a minute: `<events-dir>/predictions/<trading_date>.jsonl`. The rule-event
//! archive keeps the probabilities of the moments an event triggered; 交易模擬 shows a recorded day as it was, with the
//! probability each stock had at every minute, and what was not kept of a day cannot be computed again with the model
//! of that day.
//!
//! Two kinds of lines. `{"models": {"5m_up": ["<id>", "<version>", <test_only>]}}` says which model each slot runs from
//! there on: written before the first row of a file B opened and whenever it changes. A row,
//! `{"code": "2344", "asof": <ns>, "p": {"5m_up": 0.6123}}`, is the first answer computed from each minute's data, with
//! the exchange time of the newest event it was computed from. `source`, `market` and `session` are named only when they
//! are not the 台股 day's.
//!
//! Only what the signal authority accepted live is kept (signals.rs), so a rebuild writes nothing. A failed write is
//! kept and tried again with the next one; past `PENDING_CAP` the oldest lines are dropped, and counted.

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::PathBuf;

const PENDING_CAP: usize = 8 << 20;
const MINUTE_NS: i64 = 60_000_000_000;

#[derive(Debug, Default)]
pub struct PredictionLog {
    dir: Option<PathBuf>,
    /// The minute each instrument's slot was last kept of, by "source|market|date|session|code|slot".
    kept: HashMap<String, i64>,
    /// date -> (identity, asof) -> the slots answered: one line each at the next write.
    rows: BTreeMap<String, BTreeMap<(String, i64), Map<String, Value>>>,
    models: Map<String, Value>,
    /// The models the file of a date was last told of.
    told: HashMap<String, Map<String, Value>>,
    /// date -> lines not on disk yet.
    pending: BTreeMap<String, String>,
    pub written: u64,
    pub dropped: u64,
    pub write_errors: u64,
    pub last_error: Option<String>,
}

impl PredictionLog {
    pub fn new(events_dir: PathBuf) -> Self {
        Self { dir: Some(events_dir.join("predictions")), ..Self::default() }
    }

    /// One accepted result (signals.rs `accept`): kept when it is its slot's first of the minute.
    pub fn take(&mut self, message: &Value, slot: &str) {
        let (Some(probability), Some(asof), Some(date)) = (message["probability"].as_f64(), message["market_cutoff_ns"].as_i64(), message["identity"]["trading_date"].as_str()) else { return };
        let identity = ["source", "market", "session", "code"].map(|name| message["identity"][name].as_str().unwrap_or("")).join("|");
        let minute = asof.div_euclid(MINUTE_NS);
        let last = self.kept.entry(format!("{date}|{identity}|{slot}")).or_insert(i64::MIN);
        if self.dir.is_none() || minute <= *last {
            return;
        }
        *last = minute;
        self.models.insert(slot.to_owned(), json!([message["model_id"], message["model_version"], message["test_only"]]));
        self.rows.entry(date.to_owned()).or_default().entry((identity, asof)).or_default()
            .insert(slot.to_owned(), json!((probability * 1e4).round() / 1e4));
    }

    /// Writes what was taken since the last time (every status interval).
    pub fn flush(&mut self) {
        for (date, rows) in std::mem::take(&mut self.rows) {
            let lines = self.pending.entry(date.clone()).or_default();
            if self.told.get(&date) != Some(&self.models) {
                lines.push_str(&format!("{}\n", json!({"models": self.models})));
                self.told.insert(date.clone(), self.models.clone());
            }
            for ((identity, asof), slots) in rows {
                let part: Vec<&str> = identity.split('|').collect();
                let mut row = json!({"code": part[3], "asof": asof, "p": slots});
                if part[..3] != ["shioaji", "STK", "DAY"] {
                    (row["source"], row["market"], row["session"]) = (json!(part[0]), json!(part[1]), json!(part[2]));
                }
                lines.push_str(&format!("{row}\n"));
            }
            // A past day's instruments are not asked of again.
            self.kept.retain(|key, _| key.get(..10).is_some_and(|day| day >= date.as_str()));
            self.told.retain(|day, _| *day >= date);
        }
        let Some(dir) = self.dir.clone() else { return };
        for (date, lines) in std::mem::take(&mut self.pending) {
            let path = dir.join(format!("{date}.jsonl"));
            let outcome = std::fs::create_dir_all(&dir).and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(&path))
                .and_then(|mut file| file.write_all(lines.as_bytes()));
            match outcome {
                Ok(()) => {
                    self.written += lines.lines().count() as u64;
                    if let Some(error) = self.last_error.take() {
                        eprintln!("[analysis_runtime] the predictions of {date} are written again after: {error}");
                    }
                }
                Err(error) => self.keep(date, lines, format!("{}: {error}", path.display())),
            }
        }
    }

    /// Lines a write failed with wait for the next one; the oldest go when they pile up.
    fn keep(&mut self, date: String, mut lines: String, error: String) {
        self.write_errors += 1;
        if self.last_error.as_ref() != Some(&error) {
            eprintln!("[analysis_runtime] writing the model's predictions failed, tried again with the next: {error}");
        }
        self.last_error = Some(error);
        if lines.len() > PENDING_CAP {
            let cut = lines[lines.len() - PENDING_CAP / 2..].find('\n').map_or(lines.len(), |at| lines.len() - PENDING_CAP / 2 + at + 1);
            let lost = lines[..cut].lines().count() as u64;
            self.dropped += lost;
            eprintln!("[analysis_runtime] {lost} prediction lines of {date} dropped: they could not be written");
            lines.drain(..cut);
            self.told.remove(&date);
        }
        self.pending.insert(date, lines);
    }

    pub fn status(&self) -> Value {
        json!({"written": self.written, "dropped": self.dropped, "write_errors": self.write_errors, "last_error": self.last_error})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 1_797_987_600_000_000_000;

    fn answer(code: &str, asof: i64, probability: f64, version: &str) -> Value {
        json!({"identity": {"source": "shioaji", "market": "STK", "trading_date": "2026-12-23", "session": "DAY", "code": code}, "probability": probability,
               "market_cutoff_ns": asof, "model_id": "m", "model_version": version, "test_only": false})
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("prediction-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn lines(dir: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(dir.join("predictions/2026-12-23.jsonl")).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    #[test]
    fn the_first_answer_of_each_minute_is_kept_with_the_model_that_gave_it() {
        let dir = folder("minutes");
        let mut log = PredictionLog::new(dir.clone());
        log.take(&answer("2344", MINUTE + 1, 0.61237, "v1"), "5m_up");
        log.take(&answer("2344", MINUTE + 1, 0.2, "v1"), "5m_down");
        log.take(&answer("2344", MINUTE + 30_000_000_000, 0.9, "v1"), "5m_up");
        log.flush();
        log.take(&answer("2344", MINUTE + MINUTE_NS, 0.5, "v1"), "5m_up");
        log.flush();
        log.take(&answer("2330", MINUTE + MINUTE_NS, 0.4, "v2"), "5m_up");
        log.flush();
        log.flush();
        let models = |version: &str| json!({"models": {"5m_down": ["m", "v1", false], "5m_up": ["m", version, false]}});
        assert_eq!(lines(&dir), vec![models("v1"), json!({"code": "2344", "asof": MINUTE + 1, "p": {"5m_up": 0.6124, "5m_down": 0.2}}),
            json!({"code": "2344", "asof": MINUTE + MINUTE_NS, "p": {"5m_up": 0.5}}),
            models("v2"), json!({"code": "2330", "asof": MINUTE + MINUTE_NS, "p": {"5m_up": 0.4}})]);
        assert_eq!((log.written, log.dropped), (5, 0));
        // A B that restarted tells the file its models again before its first row.
        let mut again = PredictionLog::new(dir.clone());
        again.take(&answer("2330", MINUTE + 2 * MINUTE_NS, 0.3, "v2"), "5m_up");
        again.flush();
        assert_eq!(lines(&dir)[5], json!({"models": {"5m_up": ["m", "v2", false]}}));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_write_is_kept_until_the_next_one() {
        let dir = folder("failed");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("predictions"), "a file where the folder belongs").unwrap();
        let mut log = PredictionLog::new(dir.clone());
        log.take(&answer("2344", MINUTE, 0.6, "v1"), "5m_up");
        log.flush();
        assert!(log.last_error.is_some() && log.written == 0);
        std::fs::remove_file(dir.join("predictions")).unwrap();
        log.flush();
        assert_eq!((log.last_error.clone(), log.written, lines(&dir).len()), (None, 2, 2));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
