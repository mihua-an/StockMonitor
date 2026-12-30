//! UI wire shapes for snapshots and deltas (docs/system-architecture/01 sections 7-9, 03 section 3).
//!
//! Blocks keep their own cut-off: the quote/tape/book come from Rust A's latest state at `version`, the minute,
//! window, day, flow and event blocks are Rust B's results at their own input watermark, signals are the
//! producer's. Nothing waits for the others. Money is sent as decimal numbers derived from the 1e4 fixed point;
//! epoch nanoseconds travel as strings (they do not fit a JavaScript Number). Volumes are decimal quantities, written by
//! crate::volume::wire (whole values as integers, no binary noise), and every summary names their `volume_unit`.

use crate::event::{minute_timestamp, InstrumentKey, PRICE_SCALE};
use crate::projection::{ProjectionCache, ProjectionEntry};
use crate::state::{Book, SymbolState};
use crate::trade_pages::{row as trade_row, RowContext};
use crate::volume::{wire as vol, wire_opt as vol_opt};
use serde_json::{json, Map, Value};

pub fn money(units: i64) -> f64 {
    units as f64 / PRICE_SCALE as f64
}

pub fn opt_money(v: Option<i64>) -> Value {
    v.map(|x| json!(money(x))).unwrap_or(Value::Null)
}

/// The index whose view shows the combined STK+OTC breadth.
pub fn breadth_index() -> InstrumentKey {
    InstrumentKey::new("shioaji", "IDX", "TAIEX")
}

pub fn summary(state: &SymbolState, breadth: Option<&Value>) -> Value {
    let (change, change_pct) = match state.change() {
        Some((c, p)) => (json!(money(c)), json!(p)),
        None => (Value::Null, Value::Null),
    };
    let q = &state.quote;
    let r = &state.reference;
    // 振幅: the day's range against the price 漲跌 is measured from, in percent.
    let amplitude = match (q.high, q.low, r.comparison_price()) {
        (Some(high), Some(low), Some(base)) if high > 0 && low > 0 && base > 0 => json!((high - low) as f64 / base as f64 * 100.0),
        _ => Value::Null,
    };
    let mut out = json!({
        "current": opt_money(q.current), "prev_close": opt_money(r.prev_close), "reference_price": opt_money(r.comparison_price()),
        "open": opt_money(q.open), "high": opt_money(q.high), "low": opt_money(q.low),
        "change": change, "change_pct": change_pct, "change_pct_unit": "percent", "amplitude": amplitude,
        "total_volume": vol_opt(q.total_volume), "prev_volume": vol_opt(r.prev_volume), "total_amount": q.total_amount, "average": opt_money(q.average),
        "status": q.status, "indicative_price": opt_money(q.indicative_price),
        "limit_up": opt_money(r.limit_up), "limit_down": opt_money(r.limit_down), "name": r.name,
        "reference_source": r.reference_source,
        "advance_count": q.advance_count, "decline_count": q.decline_count, "flat_count": q.flat_count,
        "limit_up_count": q.limit_up_count, "limit_down_count": q.limit_down_count,
        "volume_unit": crate::volume::unit(&state.key.instrument.source, &state.key.instrument.market),
        "price_minute": q.price_minute, "price_exchange_ts_ns": q.price_exchange_ts_ns.to_string(),
        "source_gaps": state.source_gaps,
    });
    // The index view shows the ONE combined STK+OTC breadth figure, never a single exchange's own counts.
    if let (Some(b), true) = (breadth, state.key.instrument == breadth_index()) {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("advance_count".into(), b.get("advance").cloned().unwrap_or(Value::Null));
            obj.insert("decline_count".into(), b.get("decline").cloned().unwrap_or(Value::Null));
            obj.insert("flat_count".into(), b.get("flat").cloned().unwrap_or(Value::Null));
            obj.insert("breadth".into(), b.clone());
        }
    }
    out
}

/// The view's tape: every print it holds as the one tape row (trade_pages::row), measured against its session's
/// comparison price.
pub fn trades(state: &SymbolState) -> Vec<Value> {
    let ctx = RowContext::of_state(state);
    state.recent_trades.iter().map(|t| trade_row(t, &ctx)).collect()
}

/// The print the state's last applied event put on its tape, as the one tape row (the trade frame): stamped with the
/// state's version when it was inserted, which may be anywhere in exchange-time order (a gap filled afterwards).
pub fn applied_trade(state: &SymbolState) -> Value {
    state.recent_trades.iter().rev().find(|t| t.version == state.version)
        .map_or(Value::Null, |t| trade_row(t, &RowContext::of_state(state)))
}

pub fn book(b: &Book) -> Value {
    json!({"bids": b.bids.iter().map(|l| json!({"price": money(l.price), "volume": vol(l.volume)})).collect::<Vec<_>>(),
        "asks": b.asks.iter().map(|l| json!({"price": money(l.price), "volume": vol(l.volume)})).collect::<Vec<_>>(),
        "bid_prices": b.bids.iter().map(|l| money(l.price)).collect::<Vec<_>>(),
        "bid_volumes": b.bids.iter().map(|l| vol(l.volume)).collect::<Vec<_>>(),
        "ask_prices": b.asks.iter().map(|l| money(l.price)).collect::<Vec<_>>(),
        "ask_volumes": b.asks.iter().map(|l| vol(l.volume)).collect::<Vec<_>>(),
        // Level change (source figure, or derived from the previous book); null where nothing is known.
        "diff_bid_vol": b.bids.iter().map(|l| vol_opt(l.diff)).collect::<Vec<_>>(),
        "diff_ask_vol": b.asks.iter().map(|l| vol_opt(l.diff)).collect::<Vec<_>>(),
        "exchange_ts_ns": b.exchange_ts_ns.to_string(), "arrival_ns": b.received_ns.to_string()})
}

/// The trend point Rust A overlays for the current minute: the latest valid price, never a claimed volume. Only a live
/// price forms a minute: a print fetched from history afterwards (a closed session viewed, a gap filled) belongs to a
/// past minute, which is B's alone -- an overlay of it drew the whole session from price-only points before B's
/// minutes replaced every one.
pub fn current_point(state: &SymbolState, entry: Option<&ProjectionEntry>) -> Value {
    if state.quote.price_backfilled {
        return Value::Null;
    }
    let (Some(price), Some(minute)) = (state.quote.current, state.quote.price_minute) else { return Value::Null };
    let key = &state.key;
    let b_minute = entry.and_then(|e| e.minutes.get(minute));
    if let Some(record) = &b_minute {
        if record.get("state").and_then(Value::as_str) == Some("FINALIZED") {
            // B already fixed this minute: its close is authoritative; do not overwrite it with a quote.
            return trend_point(record, &key.instrument, &key.session.trading_date);
        }
    }
    let mut point = b_minute.map(|r| trend_point(&r, &key.instrument, &key.session.trading_date)).unwrap_or_else(|| {
        let ts = minute_timestamp(&key.instrument.market, &key.session.trading_date, minute);
        json!({"minute": minute, "time": clock_label(minute), "timestamp": ts, "minute_timestamp": ts,
               "volume": Value::Null, "minute_volume": Value::Null})
    });
    if let Some(obj) = point.as_object_mut() {
        let p = money(price);
        obj.insert("close".into(), json!(p));
        obj.insert("price".into(), json!(p));
        obj.insert("forming".into(), json!(true));
        obj.insert("state".into(), json!("FORMING"));
        obj.insert("price_source".into(), json!("market_runtime"));
        // 均價 of the forming minute: the quote's running average is the newest; without one B's stays.
        if let Some(a) = state.quote.average {
            obj.insert("average_price".into(), json!(money(a)));
        }
        for f in ["high", "low", "open"] {
            let merged = match (obj.get(f).and_then(Value::as_f64), f) {
                (Some(v), "high") => json!(v.max(p)),
                (Some(v), "low") => json!(v.min(p)),
                (Some(v), _) => json!(v),
                (None, _) => json!(p),
            };
            obj.insert(f.into(), merged);
        }
    }
    point
}

/// The wall-clock HH:MM of a session minute. A night session counts its minutes on from its trading day's midnight
/// (04:23 the next morning is minute 1703), so the label wraps at 24 hours: "04:23", never "28:23".
pub fn clock_label(minute: i32) -> String {
    let clock = minute.rem_euclid(24 * 60);
    format!("{:02}:{:02}", clock / 60, clock % 60)
}

/// Map one Rust B minute record to the renderer's trend-point vocabulary (B records already carry most fields).
pub fn trend_point(record: &Value, instrument: &InstrumentKey, trading_date: &str) -> Value {
    let mut point = record.clone();
    if let Some(obj) = point.as_object_mut() {
        let minute = obj.get("minute").and_then(Value::as_i64).unwrap_or(0) as i32;
        if !obj.contains_key("timestamp") {
            let ts = minute_timestamp(&instrument.market, trading_date, minute);
            obj.insert("timestamp".into(), json!(ts.clone()));
            obj.insert("minute_timestamp".into(), json!(ts));
        }
        obj.entry("time").or_insert_with(|| json!(clock_label(minute)));
        if let Some(close) = obj.get("close").cloned() {
            obj.entry("price").or_insert(close);
        }
        if let Some(v) = obj.get("volume").cloned() {
            obj.entry("minute_volume").or_insert(v);
        }
    }
    point
}

pub fn trend(state: Option<&SymbolState>, entry: Option<&ProjectionEntry>, instrument: &InstrumentKey, trading_date: &str) -> Vec<Value> {
    let mut points: Vec<Value> = entry
        .map(|e| e.minutes.values().map(|r| trend_point(&r, instrument, trading_date)).collect())
        .unwrap_or_default();
    if let Some(state) = state {
        let point = current_point(state, entry);
        if let Some(minute) = point.get("minute").and_then(Value::as_i64) {
            points.retain(|p| p.get("minute").and_then(Value::as_i64) != Some(minute));
            points.push(point);
            points.sort_by_key(|p| p.get("minute").and_then(Value::as_i64).unwrap_or(0));
        }
    }
    points
}

pub struct Identity<'a> {
    pub stream_id: &'a str,
    pub durable_stream_id: &'a str,
    pub runtime_epoch: u64,
}

pub fn snapshot(id: &Identity, instrument: &InstrumentKey, trading_date: &str, session: &str, state: Option<&SymbolState>,
                entry: Option<&ProjectionEntry>, breadth: Option<&Value>, view_sequence: u64,
                committed: u64, demand_state: Value, subscription_id: Value, channels: &[String]) -> Value {
    let e = entry;
    let signals = e.and_then(|e| e.signals.clone()).map(Value::Object).unwrap_or(Value::Null);
    let day = e.map(|e| e.day.value()).unwrap_or(Value::Null);
    let mut out = json!({
        "subscription_id": subscription_id,
        "symbol": instrument.wire(), "source": instrument.source, "market": instrument.market, "code": instrument.code,
        "trading_date": trading_date, "session": session,
        "volume_unit": crate::volume::unit(&instrument.source, &instrument.market),
        "stream_id": id.stream_id, "daemon_instance_id": id.stream_id, "durable_stream_id": id.durable_stream_id,
        "runtime_epoch": id.runtime_epoch,
        "generation": state.map(|s| s.generation).unwrap_or(0),
        "sequence": view_sequence, "watermark": view_sequence,
        "state_version": state.map(|s| s.version).unwrap_or(0),
        "durable_watermark": committed,
        "coverage": coverage(state, e, &day),
        "channel_arrival_us": state.map(arrivals).unwrap_or(Value::Null),
        "meta": {
            "state_versions": state.map(|s| json!(s.block_versions)).unwrap_or(Value::Null),
            "projection": ProjectionCache::meta_wire(e),
            "demand": demand_state,
            "latest_durable_sequence": state.map(|s| s.last_durable_sequence),
        },
    });
    // The blocks are moved in (see `object`): a US day's are megabytes.
    out["summary"] = state.map(|s| summary(s, breadth)).unwrap_or_else(|| json!({}));
    out["trades"] = Value::Array(state.map(trades).unwrap_or_default());
    out["orderbook"] = state.map(|s| book(&s.book)).unwrap_or_else(|| json!({}));
    out["trend"] = Value::Array(trend(state, e, instrument, trading_date));
    out["windows"] = e.map(|e| e.windows.clone()).unwrap_or(Value::Null);
    out["price_volume"] = day.get("price_volume").cloned().unwrap_or_else(|| json!({}));
    out["day"] = day;
    out["tradeflow"] = e.map(|e| e.flow.value()).filter(|v| !v.is_null()).unwrap_or_else(|| json!({}));
    out["signals"] = signals;
    out["events"] = Value::Array(e.map(|e| e.events.iter().cloned().collect()).unwrap_or_default());
    if sends_minutes(channels) {
        out["minutes"] = Value::Array(e.map(ProjectionCache::minutes_wire).unwrap_or_default());
    }
    out
}

/// `minutes` (B's raw minute records) duplicates `trend` (~270 KB of a ~680 KB stock snapshot) and no subscribed client
/// reads it: a subscription gets it only by asking for the `minutes` channel. Every product-list row subscribes,
/// so returning to the live page re-sent ~50 MB and froze the renderer. One-shot reads (no channels)
/// keep the full payload. Not built when it is not sent: a snapshot is built under the lock every event waits for.
fn sends_minutes(channels: &[String]) -> bool {
    channels.is_empty() || channels.iter().any(|c| c == "minutes")
}

#[cfg(test)]
mod trim_tests {
    use super::*;

    #[test]
    fn a_night_minute_after_midnight_is_labelled_with_the_clock() {
        assert_eq!(clock_label(15 * 60), "15:00");
        assert_eq!(clock_label(28 * 60 + 23), "04:23");
        assert_eq!(clock_label(29 * 60), "05:00");
        let point = trend_point(&json!({"minute": 28 * 60 + 23, "close": 1.0}),
                                &InstrumentKey::parse("shioaji:FUT:TXFR1").unwrap(), "2026-10-15");
        assert_eq!(point["time"], "04:23");
    }

    #[test]
    fn a_subscription_gets_minutes_only_by_asking_and_a_one_shot_read_keeps_everything() {
        let id = Identity { stream_id: "s", durable_stream_id: "d", runtime_epoch: 1 };
        let of = |channels: &[&str]| snapshot(&id, &InstrumentKey::new("shioaji", "STK", "2330"), "2026-10-15", "DAY", None, None, None, 1, 0,
            Value::Null, Value::Null, &channels.iter().map(|c| c.to_string()).collect::<Vec<_>>());
        let view = of(&["summary", "trend"]);
        assert!(view.get("minutes").is_none() && view.get("trend").is_some());
        assert!(of(&["minutes"]).get("minutes").is_some());
        assert!(of(&[]).get("minutes").is_some(), "a one-shot read");
    }
}

/// `day`: the entry's day block, decoded once by the snapshot.
pub fn coverage(state: Option<&SymbolState>, entry: Option<&ProjectionEntry>, day: &Value) -> Value {
    json!({
        "quote": state.is_some_and(|s| s.quote.current.is_some()),
        "recent_trades": state.is_some_and(|s| !s.recent_trades.is_empty()),
        "orderbook": state.is_some_and(|s| !s.book.bids.is_empty() || !s.book.asks.is_empty()),
        "trend": entry.is_some_and(|e| !e.minutes.is_empty()) || state.is_some_and(|s| s.quote.current.is_some()),
        "minutes": entry.is_some_and(|e| !e.minutes.is_empty()),
        "trade_flow": entry.is_some_and(|e| !e.flow.is_null()),
        "price_levels": day.get("price_volume").is_some_and(|p| p.get("buckets").is_some()),
        "signals": entry.is_some_and(|e| e.signals.is_some()),
        "events": entry.is_some_and(|e| !e.events.is_empty()),
    })
}

pub fn arrivals(state: &SymbolState) -> Value {
    json!({"summary": state.arrivals.summary_us, "trades": state.arrivals.trades_us, "orderbook": state.arrivals.orderbook_us,
           "trend": state.arrivals.summary_us, "resolution": "epoch_microseconds"})
}

/// An object of values that are moved into it. `json!({"k": value})` walks and copies every value again: on the ingest
/// path, under the lock every event waits for, the copies of a frame cost several times what making it did.
pub fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    Value::Object(fields.into_iter().map(|(name, value)| (name.to_owned(), value)).collect())
}

/// A message to one client: its payload is written as it is, not copied into another value first.
#[derive(serde::Serialize)]
pub struct Message<'a> {
    #[serde(rename = "type")]
    pub kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<&'a Value>,
    pub payload: &'a Value,
}

impl Message<'_> {
    pub fn bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
}

/// The part of a delta every view gets alike, encoded once: identity, what changed and the payload. What differs by view --
/// its subscription, its own contiguous sequence -- and the send time are put in front of it (`view_delta`).
pub fn delta(id: &Identity, state_key: &crate::event::StateKey, generation: u64, delta_type: &str,
             channels: &[&str], payload: &Value, extra: &Map<String, Value>) -> Vec<u8> {
    #[derive(serde::Serialize)]
    struct Body<'a> {
        symbol: String,
        source: &'a str,
        market: &'a str,
        code: &'a str,
        trading_date: &'a str,
        session: &'a str,
        stream_id: &'a str,
        daemon_instance_id: &'a str,
        runtime_epoch: u64,
        generation: u64,
        delta_type: &'a str,
        channels: &'a [&'a str],
        payload: &'a Value,
    }
    let instrument = &state_key.instrument;
    let body = Body { symbol: instrument.wire(), source: &instrument.source, market: &instrument.market, code: &instrument.code,
        trading_date: &state_key.session.trading_date, session: &state_key.session.session, stream_id: id.stream_id,
        daemon_instance_id: id.stream_id, runtime_epoch: id.runtime_epoch, generation, delta_type, channels, payload };
    let mut out = serde_json::to_vec(&body).unwrap_or_default();
    out.pop();
    for (name, value) in extra {
        out.push(b',');
        serde_json::to_writer(&mut out, name).expect("a string encodes");
        out.push(b':');
        serde_json::to_writer(&mut out, value).expect("a value encodes");
    }
    out.push(b'}');
    out
}

/// When a delta's event was received and sent, echoed by the renderer for UI latency: (version, backend_received_us,
/// a_received_us, a_sent_us).
pub type DeltaTrace = (u64, u64, u64, u64);

/// One view's delta: `body` (`delta`) with the view's own fields in front.
pub fn view_delta(subscription_id: &str, sequence: u64, trace: Option<DeltaTrace>, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 256);
    out.extend_from_slice(b"{\"subscription_id\":");
    serde_json::to_writer(&mut out, subscription_id).expect("a string encodes");
    out.extend_from_slice(format!(",\"sequence\":{sequence},\"watermark\":{sequence},").as_bytes());
    if let Some((version, backend, received, sent)) = trace {
        out.extend_from_slice(format!("\"trace\":{{\"version\":{version},\"backend_received_us\":{backend},\"a_received_us\":{received},\"a_sent_us\":{sent}}},").as_bytes());
    }
    out.extend_from_slice(&body[1..]);
    out
}

/// The message carrying one view delta, or several in one batch.
pub fn delta_message(items: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(items.iter().map(|i| i.len() + 1).sum::<usize>() + 64);
    match items {
        [one] => {
            out.extend_from_slice(b"{\"type\":\"view.delta\",\"payload\":");
            out.extend_from_slice(one);
            out.push(b'}');
        }
        many => {
            out.extend_from_slice(b"{\"type\":\"view.delta.batch\",\"payload\":{\"items\":[");
            for (i, item) in many.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                out.extend_from_slice(item);
            }
            out.extend_from_slice(b"]}}");
        }
    }
    out
}

#[cfg(test)]
mod delta_tests {
    use super::*;
    use crate::event::{SessionKey, StateKey};

    #[test]
    fn a_views_delta_is_the_shared_body_with_its_own_fields() {
        let key = StateKey { instrument: InstrumentKey::new("shioaji", "STK", "2330"), session: SessionKey { trading_date: "2026-09-29".into(), session: "DAY".into() } };
        let id = Identity { stream_id: "s", durable_stream_id: "d", runtime_epoch: 7 };
        let extra: Map<String, Value> = [("durable_sequence".to_string(), json!(9)), ("\"odd".to_string(), json!(null))].into_iter().collect();
        let body = delta(&id, &key, 3, "trade.frame", &["summary", "trades"], &json!({"summary": {"current": 1.5}}), &extra);
        let one: Value = serde_json::from_slice(&view_delta("sub-\"1", 12, Some((5, 1, 2, 3)), &body)).unwrap();
        assert_eq!(one, json!({"subscription_id": "sub-\"1", "sequence": 12, "watermark": 12,
            "trace": {"version": 5, "backend_received_us": 1, "a_received_us": 2, "a_sent_us": 3},
            "symbol": "shioaji:STK:2330", "source": "shioaji", "market": "STK", "code": "2330", "trading_date": "2026-09-29", "session": "DAY",
            "stream_id": "s", "daemon_instance_id": "s", "runtime_epoch": 7, "generation": 3, "delta_type": "trade.frame",
            "channels": ["summary", "trades"], "payload": {"summary": {"current": 1.5}}, "durable_sequence": 9, "\"odd": null}));
        let plain = view_delta("v", 1, None, &body);
        assert!(serde_json::from_slice::<Value>(&plain).unwrap().get("trace").is_none());
        let single: Value = serde_json::from_slice(&delta_message(std::slice::from_ref(&plain))).unwrap();
        assert_eq!((single["type"].as_str(), single["payload"]["sequence"].as_u64()), (Some("view.delta"), Some(1)));
        let batch: Value = serde_json::from_slice(&delta_message(&[plain.clone(), plain])).unwrap();
        assert_eq!((batch["type"].as_str(), batch["payload"]["items"].as_array().map(Vec::len)), (Some("view.delta.batch"), Some(2)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::{SessionKey, StateKey};
    use crate::projection::ProjectionCache;

    #[test]
    fn a_finalized_b_minute_is_never_overwritten_by_a_quote_and_a_forming_one_takes_the_latest_price() {
        let key = StateKey { instrument: InstrumentKey::new("shioaji", "STK", "2330"), session: SessionKey { trading_date: "2026-09-29".into(), session: "DAY".into() } };
        let mut cache = ProjectionCache::default();
        let item = json!({"block": "minutes", "input_watermark": 1, "revision": 1, "data": {"minutes": [
            {"minute": 570, "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.5, "volume": 10, "state": "FINALIZED", "revision": 1},
            {"minute": 571, "open": 100.5, "high": 100.8, "low": 100.2, "close": 100.6, "average_price": 100.4, "volume": 4, "state": "FORMING", "revision": 1}]}});
        cache.publish(crate::projection::PublishRequest::from_item(key.clone(), 1, &item).unwrap(), 10, 1);
        let entry = cache.entry(&key);
        let mut engine = crate::state::Engine::default();
        let mut ev = crate::state::tests_support::trade_event("2330", 1, 1_012_000);
        ev.payload = match ev.payload { crate::event::Payload::Trade { .. } => crate::event::Payload::Trade {
            price: 1_012_000, volume: 1.0, total_volume: 1.0, side: 1, trade_id: "1".into(), minute: 571,
            open: 0, high: 0, low: 0, average: 0, total_amount: 0.0, amount: 0.0, simtrade: false, bid_side_total_vol: None, ask_side_total_vol: None, auction: false, after_hours: false, condition: None, no_last_sale: false }, p => p };
        engine.apply(&ev);
        let state = engine.state(&key).unwrap();
        let points = trend(Some(state), entry, &key.instrument, "2026-09-29");
        assert_eq!(points[1]["average_price"], 100.4, "no quote average yet: the forming minute keeps B's 均價");
        assert_eq!(points.len(), 2);
        assert_eq!(points[0]["close"], 100.5, "finalized minute keeps B's close");
        assert_eq!(points[1]["close"], 101.2, "forming minute shows A's latest price");
        assert_eq!(points[1]["high"], 101.2);
        assert_eq!(points[1]["volume"], 4, "volume stays B's; A never claims one");
        let mut ev2 = crate::state::tests_support::trade_event("2330", 2, 1_013_000);
        ev2.payload = match ev2.payload { crate::event::Payload::Trade { .. } => crate::event::Payload::Trade {
            price: 1_013_000, volume: 1.0, total_volume: 2.0, side: 1, trade_id: "2".into(), minute: 571,
            open: 0, high: 0, low: 0, average: 1_005_000, total_amount: 0.0, amount: 0.0, simtrade: false, bid_side_total_vol: None, ask_side_total_vol: None, auction: false, after_hours: false, condition: None, no_last_sale: false }, p => p };
        engine.apply(&ev2);
        let state = engine.state(&key).unwrap();
        let with_average = trend(Some(state), entry, &key.instrument, "2026-09-29");
        assert_eq!(with_average[1]["average_price"], 100.5, "the quote's newer running average is the forming minute's 均價");
    }
}

