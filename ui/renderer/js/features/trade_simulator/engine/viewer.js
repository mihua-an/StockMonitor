// One page's market data socket: the views it subscribed, answered from the replayed day in Market Runtime's messages
// (docs/system-architecture/04), so 即時報價 runs on it unchanged. A step's changes go out once per view; the selected
// product and a view that asks for the day get everything, the others their quote.
import { ANALYSIS_MS, minuteClock, money } from "./units.js";
import { dateAfter } from "./recorded_day.js";

const TRADES_A_STEP = 100;
const STREAM = "simulator";

export class Viewer {
  /** `reply(type, payload)` sends one message to the page. */
  constructor(day, reply) {
    this.of = day; this.reply = reply;
    this.subscriptions = new Map(); this.made = 0; this.focus = { shioaji: "", futu: "" };
    this.greeted = false; this.sentEvents = null; this.analysedAt = 0;
    const opens = (name) => day.session.hours.us.find((held) => held.session === name && !held.continues).open;
    this.usOpens = { day: opens("PRE"), night: opens("OVERNIGHT") };
  }

  receive(type, spec) {
    const { of } = this;
    if (type === "health") {
      this.reply("health", { status: "serving", service_id: "market_runtime", protocol: 2 });
      if (!this.greeted) { this.greeted = true; this.reply("session.current", this.#session()); }
    } else if (type === "view.subscribe") {
      const id = `${STREAM}-${++this.made}-${spec.code}`;
      this.subscriptions.set(id, { spec, seq: 0 });
      this.reply("view.subscription.accepted", { request_id: spec.request_id, subscription_id: id, stream_id: STREAM, daemon_instance_id: STREAM, watermark: 0, snapshot_follows: true });
      this.#snapshot(id, spec.request_id);
    } else if (type === "view.unsubscribe") {
      for (const [id, held] of this.subscriptions) if (id === spec.subscription_id || (!spec.subscription_id && held.spec.request_id === spec.request_id)) this.subscriptions.delete(id);
    } else if (type === "view.snapshot" || type === "view.resync") {
      if (this.subscriptions.has(spec.subscription_id)) this.#snapshot(spec.subscription_id, spec.request_id);
    } else if (type === "focus.set") {
      const source = spec.source || "shioaji", code = String(spec.code || "").toUpperCase(), moved = this.focus[source] !== code;
      this.focus[source] = code;
      this.reply("focus.set.ack", { ...spec, ok: true, generation: 1 });
      // A product not selected is sent its quote alone; selected, it gets the rest at once.
      if (moved) for (const [id, held] of this.subscriptions) if (held.spec.code === code) this.#snapshot(id);
    } else if (type === "events.subscribe") {
      this.sentEvents = 0;
      this.reply("events.snapshot", { current_trading_date: of.day, presentation: "CURRENT", presentation_trading_date: of.day, events: this.#eventsUntilNow() });
    } else if (type === "flow.large_orders") {
      const tape = of.stocks.get(spec.code)?.tape;
      const rows = tape ? tape.largeWire(of.epochNs, { from: spec.from_minute, to: spec.to_minute, limit: spec.limit, side: spec.side === "BUY" ? 1 : spec.side === "SELL" ? -1 : 0 }) : [];
      this.reply("flow.large_orders.result", { request_id: spec.request_id, ok: true, rows, truncated: false });
    }
  }

  #session() {
    const { day, night, evening, morning, usRegular } = this.of, { futures: daytime, night: dark } = this.of.session.hours, { day: usDay, night: usNight } = this.usOpens;
    const stamp = (date, clock) => `${date}T${clock}:00+08:00`, own = { trading_date: day, session: "DAY" }, before = night ? { trading_date: night.trading_date, session: "NIGHT" } : own;
    const entry = (session, live, start, end, partitions) => ({ session, trading_date: day, display_date: partitions.at(-1).trading_date, live, phase: live ? "LIVE" : "CLOSED", window_start: start, window_end: end, partitions });
    const part = (date, from, to) => ({ trading_date: date, from, to }), opened = night?.trading_date || day;
    return {
      equity: { trading_date: day, live: true, session: "DAY", phase: "LIVE" },
      futures: { DAY: entry("DAY", true, stamp(day, minuteClock(daytime.open)), stamp(day, minuteClock(daytime.close)), [own]),
        NIGHT: entry("NIGHT", false, stamp(opened, minuteClock(dark.open)), stamp(dateAfter(opened), minuteClock(dark.close)), [before]),
        FULL: entry("FULL", true, stamp(opened, minuteClock((night ? dark : daytime).open)), stamp(day, minuteClock(daytime.close)), night ? [before, own] : [own]) },
      us: { trading_date: morning, phase: "overnight", market_day: "whole", day_regular_close: this.of.usCloses.get(usRegular),
        windows: { day: [part(usRegular, usDay, usNight)], overnight: [part(evening, usNight, 1440), part(morning, 0, usDay)],
          full: [part(evening, usNight, 1440), part(morning, 0, usNight)] } },
    };
  }

  #eventsUntilNow() {
    const { events, now } = this.of, out = [];
    while (this.sentEvents < events.length && events[this.sentEvents][0] <= now) out.push(events[this.sentEvents++][1]);
    return out;
  }

  // ------------------------------------------------------------------ one step's changes
  step() {
    const wall = performance.now(), analyse = wall - this.analysedAt >= ANALYSIS_MS;
    if (analyse) this.analysedAt = wall;
    const items = [];
    for (const [id, held] of this.subscriptions) {
      for (const [type, channels, payload] of this.#changesOf(held, analyse)) {
        held.seq += 1;
        items.push({ delta_type: type, channels, payload, subscription_id: id, sequence: held.seq, ...this.#identity(held.spec) });
      }
    }
    if (items.length) this.reply("view.delta.batch", { items });
    if (this.sentEvents === null) return;
    const events = this.#eventsUntilNow();
    if (events.length) this.reply("events.tape", { trading_date: this.of.day, events });
  }

  #watched(spec) {
    const code = String(spec.code || "").toUpperCase();
    return code === this.focus.shioaji || code === this.focus.futu || (spec.channels || []).includes("day") || (spec.channels || []).includes("orderbook");
  }

  #identity(spec) {
    return { stream_id: STREAM, daemon_instance_id: STREAM, session_generation: 1,
      session_key: { source: spec.source || "shioaji", market: spec.market, logical_code: spec.code, contract_code: spec.code, trading_date: spec.trading_date || this.of.evening, session: spec.session } };
  }

  #snapshot(id, requestId = null) {
    const held = this.subscriptions.get(id), { spec } = held, date = spec.trading_date || this.of.evening;
    this.reply("view.snapshot", { ...spec, ...this.#stateOf(spec), ...this.#identity(spec), trading_date: date, subscription_id: id, request_id: requestId, sequence: held.seq, watermark: held.seq, protocol_version: 1 });
  }

  // ------------------------------------------------------------------ a product's whole state
  #sourceOf(spec) {
    const code = String(spec.code || "").toUpperCase();
    if (code.startsWith("US.")) return { kind: "us", item: this.of.us.get(code) };
    if (code === "TXFR1") return { kind: "fut" };
    if (spec.market === "IDX") return { kind: "idx", item: this.of.indexes.get(code) };
    return { kind: "stock", item: spec.market === "STK" ? this.of.stocks.get(code) : null };
  }

  #stockPoint(bar) {
    const at = `${this.of.day}T${minuteClock(bar.minute)}:00+08:00`;
    return { minute: bar.minute, time: minuteClock(bar.minute), timestamp: at, minute_timestamp: at, open: money(bar.open), high: money(bar.high), low: money(bar.low), close: money(bar.close), price: money(bar.close),
      volume: bar.volume, minute_volume: bar.volume, average_price: bar.average ? money(bar.average) : null };
  }
  #priced(rows) { return rows.filter((bar) => bar.close !== null).map((bar) => this.#stockPoint(bar)); }

  #nightTrend() {
    const { trading_date: date, minutes } = this.of.night;
    return minutes.map(([minute, open, high, low, close, volume, average]) => {
      const at = `${minute >= 1440 ? dateAfter(date) : date}T${minuteClock(minute)}:00+08:00`;
      return { minute, time: minuteClock(minute), timestamp: at, minute_timestamp: at, open: money(open), high: money(high), low: money(low), close: money(close), price: money(close), volume, minute_volume: volume, average_price: average ? money(average) : null };
    });
  }

  #nightSummary() {
    const rows = this.of.night.minutes, last = rows.at(-1);
    const reference = money(this.of.futures.facts.reference_price), current = money(last[4]);
    return { current, open: money(rows[0][1]), high: money(Math.max(...rows.map((r) => r[2]))), low: money(Math.min(...rows.map((r) => r[3]))), reference_price: reference, prev_close: reference, change: current - reference, change_pct: ((current - reference) / reference) * 100,
      total_volume: rows.reduce((sum, r) => sum + r[5], 0), status: "live", reference_source: "provider", price_exchange_ts_ns: "1" };
  }

  /** The New York date and minute of a Taipei one. */
  #usSlot(minute) { const at = minute + this.of.usShift; return at >= 1440 ? [this.of.morning, at - 1440] : [this.of.evening, at]; }
  #usPoint(date, minute, { open, high, low, close, volume, amount, traded }) {
    const time = minuteClock(minute);
    return { minute, time, timestamp: `${date}T${time}:00`, minute_timestamp: `${date}T${time}:00`, open: money(open), high: money(high), low: money(low), close: money(close), price: money(close), volume, minute_volume: volume, amount, average_price: null, synthetic: !traded };
  }
  #usTrend(item, date) {
    const past = (item.history[date] || []).map(([minute, open, high, low, close, volume, , amount, traded]) => this.#usPoint(date, minute, { open, high, low, close, volume, amount, traded }));
    const live = item.tape.orderedMinutes().filter((bar) => bar.close !== null && this.#usSlot(bar.minute)[0] === date)
      .map((bar) => this.#usPoint(date, this.#usSlot(bar.minute)[1], { ...bar, amount: money(bar.amount), traded: true }));
    return [...past, ...live];
  }
  #usSummary(item) {
    const rows = item.history[this.of.evening], [open = null, high = null, low = null] = item.facts.day_bar || [];
    const last = item.tape.last ?? item.facts.earlier_close, base = item.tape.referenceAt(this.of.minute);
    return { name: item.facts.name, current: money(last), prev_close: money(base), reference_price: money(base), open: money(open), high: money(high), low: money(low),
      change: last && base ? money(last - base) : null, change_pct: last && base ? ((last - base) / base) * 100 : null, amplitude: high && base ? ((high - low) / base) * 100 : null,
      total_volume: rows.reduce((sum, r) => sum + r[5], 0) + item.tape.volume, status: "live", price_exchange_ts_ns: this.of.epochNs(item.tape.lastAt), reference_source: "provider" };
  }

  /** The bars of the US date so far; 盤前, 盤中, 盤後 and 夜盤 each count their own from its start. Its daily bar is the regular
   * session's, by the source's quote: the prints do not cover every exchange. */
  #usDay(item) {
    const rows = this.#usTrend(item, this.of.evening).filter((p) => !p.synthetic), fixed = {}, close = this.of.usCloses.get(this.of.evening), starts = this.of.session.hours.us.map((held) => (held.session === "POST" ? close : held.open));
    for (const size of [3, 5, 15, 30, 60]) {
      const bars = new Map();
      for (const p of rows) {
        const open = starts.findLast((start) => start <= p.minute), start = open + Math.floor((p.minute - open) / size) * size, held = bars.get(start);
        if (!held) bars.set(start, { timeframe: `k${size}`, start_minute: start, end_minute: start + size - 1, open: p.open, high: p.high, low: p.low, close: p.close, volume: p.volume });
        else { held.high = Math.max(held.high, p.high); held.low = Math.min(held.low, p.low); held.close = p.close; held.volume += p.volume; }
      }
      fixed[`k${size}`] = [...bars.values()];
    }
    const [open, high, low, last, volume] = item.facts.day_bar || [];
    return { fixed_k: fixed, daily_bar: item.facts.day_bar ? { open: money(open), high: money(high), low: money(low), close: money(last), volume } : null };
  }

  #stateOf(spec) {
    const { kind, item } = this.#sourceOf(spec);
    if (kind === "fut") {
      if (!this.of.futures) return {};
      if (spec.session === "NIGHT") return this.of.night ? { summary: this.#nightSummary(), trend: this.#nightTrend() } : {};
      return { summary: this.of.futures.summary(), trend: this.#priced(this.of.futures.orderedMinutes()) };
    }
    if (!item) return {};
    if (kind === "idx") return { summary: item.summary(), trend: this.#priced(item.orderedMinutes()) };
    if (kind === "us") {
      const trend = this.#usTrend(item, spec.trading_date || this.of.evening);
      if ((spec.channels || []).includes("day")) return { trend, day: this.#usDay(item) };
      if (spec.trading_date) return { trend };
      return { summary: this.#usSummary(item), trend, trades: item.tape.window.map((print) => item.tape.tradeWire(print, this.of.epochNs)), orderbook: item.tape.bookWire(this.of.epochNs), windows: item.tape.windowsWire(this.of.now) };
    }
    const { tape } = item;
    const row = { summary: tape.summary(), windows: tape.windowsWire(this.of.now), trend: this.#priced(tape.orderedMinutes()), signals: this.of.signalsOf(spec.code) };
    if (!this.#watched(spec)) return row;
    return { ...row, trades: tape.window.map((print) => tape.tradeWire(print, this.of.epochNs)), orderbook: tape.bookWire(this.of.epochNs), day: tape.dayWire(), price_volume: tape.ladderWire(), tradeflow: tape.flowWire(this.of.epochNs) };
  }

  #changesOf(held, analyse) {
    const { spec } = held, { kind, item } = this.#sourceOf(spec);
    if (kind === "stock" && item) return this.#stockChanges(held, item, analyse);
    if (kind === "us" && item) return this.#usChanges(held, item, analyse);
    const line = kind === "fut" ? (spec.session === "NIGHT" ? null : this.of.futures) : item;
    if (!line || held.at === line.next) return [];
    held.at = line.next;
    return [["summary.updated", ["summary"], line.summary()], ...this.#trendSince(held, line, (bar) => this.#stockPoint(bar))];
  }

  /** Every minute from the last one sent on: moving fast skips none. */
  #trendSince(held, line, pointOf) {
    const rows = line.orderedMinutes().filter((bar) => bar.close !== null && bar.minute >= (held.sentMinute ?? 0));
    if (!rows.length) return [];
    held.sentMinute = rows.at(-1).minute;
    const points = rows.map(pointOf).filter(Boolean);
    return points.length ? [["minutes.upsert", ["trend"], { points }]] : [];
  }

  #stockChanges(held, { tape }, analyse) {
    const out = [], moved = held.revision !== tape.revision, watched = this.#watched(held.spec);
    if (moved) out.push(["summary.updated", ["summary"], tape.summary()]);
    if (watched) {
      for (const print of tape.newTrades) out.push(["trade.append", ["trades"], tape.tradeWire(print, this.of.epochNs)]);
      if (tape.bookMoved) out.push(["orderbook.latest", ["orderbook"], tape.bookWire(this.of.epochNs)]);
    }
    if (moved) out.push(...this.#trendSince(held, tape, (bar) => this.#stockPoint(bar)));
    held.revision = tape.revision;
    if (analyse && (held.analysed !== tape.revision || held.minute !== this.of.minute)) {
      held.analysed = tape.revision; held.minute = this.of.minute;
      out.push(["windows.updated", ["windows"], tape.windowsWire(this.of.now)]);
      if (watched) {
        out.push(["day.updated", ["day", "price_volume"], tape.dayWire()]);
        out.push(["tradeflow.updated", ["tradeflow"], tape.flowWire(this.of.epochNs)]);
      }
    }
    if (analyse) {
      const signals = this.of.signalsOf(held.spec.code), text = JSON.stringify(Object.values(signals.model_predictions || {}).map((p) => [p.status, p.asof]));
      if (held.signals !== text && signals.model_predictions) { held.signals = text; out.push(["signals.frame", ["signals"], { signals }]); }
    }
    return out;
  }

  #usChanges(held, item, analyse) {
    const { tape } = item, out = [], dated = Boolean(held.spec.trading_date);
    const moved = held.revision !== tape.revision;
    if (moved) {
      if (!dated) out.push(["summary.updated", ["summary"], this.#usSummary(item)]);
      out.push(...this.#trendSince(held, tape, (bar) => {
        const [date, minute] = this.#usSlot(bar.minute);
        return date === (held.spec.trading_date || this.of.evening) ? this.#usPoint(date, minute, { ...bar, amount: money(bar.amount), traded: true }) : null;
      }));
    }
    held.revision = tape.revision;
    if (!dated && this.#watched(held.spec)) {
      for (const print of tape.newTrades.slice(-TRADES_A_STEP)) out.push(["trade.append", ["trades"], tape.tradeWire(print, this.of.epochNs)]);
      if (tape.bookMoved) out.push(["orderbook.latest", ["orderbook"], tape.bookWire(this.of.epochNs)]);
    }
    if ((held.spec.channels || []).includes("day") && analyse && held.analysed !== tape.revision) { held.analysed = tape.revision; out.push(["day.updated", ["day"], this.#usDay(item)]); }
    if (!dated && analyse && held.analysed !== tape.revision) { held.analysed = tape.revision; out.push(["windows.updated", ["windows"], tape.windowsWire(this.of.now)]); }
    return out;
  }
}
