// One product of the replayed day, moved forward print by print and book by book: whatever is read of it was computed
// from what had happened by then. The minute bars, large orders, price ladder and rolling windows follow Rust B's rules
// (native/analysis_runtime/src/accum.rs, projection.rs, rules.rs), and are read out in Market Runtime's field names.
import { barMinute, isNextDate, sessionAt } from "./session_hours.js";
import { clockOf, minuteClock, money } from "./units.js";

const TRIAL = 1, AUCTION = 2, NO_LAST_SALE = 4;

const TRADE_WIDTH = 6;
/** Whether a print has a 內外盤 side at all: a call auction's match and a print that sets no last sale are nobody's order
 * (event.rs `tape_side`, accum.rs `add_trade`); the side the source marks on them is only the price move. */
const hasSide = (flag) => !(flag & (AUCTION | NO_LAST_SALE));

/** The size a print is held to at the reference price (rules.rs `cutoff`), or null. */
export function largeOrderCutoff(rule, reference) {
  if (!rule) return null;
  if (rule.threshold_type !== "amount_by_price") return rule.threshold ?? null;
  const points = rule.price_points || [];
  if (!(reference > 0) || points.length < 2) return null;
  const price = money(reference), at = points.findIndex((point, i) => i > 0 && price <= point.price), [a, b] = at < 0 ? points.slice(-2) : [points[at - 1], points[at]];
  return a.amount * (price / a.price) ** (Math.log(b.amount / a.amount) / Math.log(b.price / a.price));
}
const sizeOf = (rule, print) => (rule.threshold_type === "volume" ? print.volume : money(print.price) * print.volume * (rule.unit_size ?? 1) * (rule.multiplier ?? 1));

const CLASSES = ["large", "small", "unclassified"];
const emptyFlow = () => new Float64Array(12); // of each class: buy, sell, unknown, count (the order of FLOW_FIELDS)
const FLOW_FIELDS = CLASSES.flatMap((name) => ["buy", "sell", "unknown", "count"].map((part) => `${name}_${part}`));
function addFlow(flow, kind, side, volume, sign = 1) {
  flow[kind * 4 + (side > 0 ? 0 : side < 0 ? 1 : 2)] += sign * volume;
  flow[kind * 4 + 3] += sign;
}
function mergeFlow(into, flow) { for (let i = 0; i < 12; i += 1) into[i] += flow[i]; }
function sideWire(flow, kind) {
  const [buy, sell, unknown, count] = flow.slice(kind * 4, kind * 4 + 4);
  const known = buy + sell, total = known + unknown;
  return { buy, sell, unknown, count, total, net: buy - sell, buy_ratio: known ? buy / known : null, sell_ratio: known ? sell / known : null };
}
const flowTotal = (flow) => flow[0] + flow[1] + flow[2] + flow[4] + flow[5] + flow[6] + flow[8] + flow[9] + flow[10];
function periodWire(flow) {
  const buy = flow[0] + flow[4] + flow[8], sell = flow[1] + flow[5] + flow[9];
  return { large: sideWire(flow, 0), small: sideWire(flow, 1), unclassified: sideWire(flow, 2), total: flowTotal(flow), buy, sell, net: buy - sell };
}

export class Tape {
  /** `trades` and `books`: the day file's integer rows (service/trade_simulator/day_file.py), `depth` levels a side.
   * `hours`: its session (session_hours.js). `rule`: the large-order rule in use, null for a product without one. `desk`
   * (matching.js) is handed every book and print as it happens. */
  constructor({ code, trades, books, depth, facts, hours, rule = null, desk = null }) {
    Object.assign(this, { code, trades, books, depth, facts, hours, rule, desk });
    this.width = 2 + depth * 4;
    this.count = trades.length / TRADE_WIDTH;
    this.bookCount = books.length / this.width;
    this.next = 0; this.nextBook = 0;
    this.running = new Float64Array(this.count); // the day's volume after each print
    for (let i = 0, sum = 0; i < this.count; i += 1) { if (!(trades[i * TRADE_WIDTH + 4] & TRIAL)) sum += trades[i * TRADE_WIDTH + 2]; this.running[i] = sum; }
    this.reference = facts.reference_price || null;
    this.last = null; this.open = null; this.high = null; this.low = null; this.volume = 0; this.amount = 0; this.lastAt = 0;
    this.indicative = null;
    this.window = []; this.minutes = new Map(); this.ladder = new Map(); this.large = [];
    this.newTrades = []; this.bookMoved = false; this.revision = 0;
    this.cutoff = largeOrderCutoff(rule, this.reference);
    this.episode = null; this.total = emptyFlow();
  }

  #peek() {
    const hasTrade = this.next < this.count;
    if (this.nextBook < (hasTrade ? this.trades[this.next * TRADE_WIDTH + 5] : this.bookCount)) return [this.nextBook, true];
    return hasTrade ? [this.next, false] : [-1, false];
  }

  /** Moves to `ms`, everything stamped then included. */
  advance(ms) {
    for (;;) {
      const [index, isBook] = this.#peek();
      if (index < 0) return;
      const at = isBook ? this.books[index * this.width] : this.trades[index * TRADE_WIDTH];
      if (at > ms) return;
      if (isBook) { this.nextBook += 1; this.#onBook(); } else { this.next += 1; this.#onTrade(index, at); }
    }
  }

  #onBook() {
    this.bookMoved = true;
    this.desk?.onBook(this.code, this.book);
  }

  /** The `index`-th book, unpacked when it is read: a day has over a million. */
  #bookAt(index) {
    if (index < 0) return null;
    const start = index * this.width, side = (offset) => {
      const levels = [];
      for (let i = 0; i < this.depth; i += 1) {
        const price = this.books[start + offset + i * 2];
        if (price > 0) levels.push([price, this.books[start + offset + i * 2 + 1]]);
      }
      return levels;
    };
    return { at: this.books[start], bids: side(2), asks: side(2 + this.depth * 2), trial: this.books[start + 1] === 1 };
  }
  get book() { return this.#bookAt(this.nextBook - 1); }
  /** The best bid or ask now; 0 without one. */
  #best(ofAsks) { return this.nextBook ? this.books[(this.nextBook - 1) * this.width + 2 + (ofAsks ? this.depth * 2 : 0)] : 0; }

  #onTrade(index, at) {
    const row = index * TRADE_WIDTH, price = this.trades[row + 1], volume = this.trades[row + 2], flag = this.trades[row + 4];
    // A trial match (試撮) only says where the auction stands.
    if (flag & TRIAL) { this.indicative = price; this.revision += 1; return; }
    this.indicative = null;
    const marked = this.trades[row + 3], noLastSale = (flag & NO_LAST_SALE) !== 0, auction = (flag & AUCTION) !== 0, sided = hasSide(flag);
    const side = !sided ? 0 : marked || (this.nextBook ? (price >= (this.#best(true) || Infinity) ? 1 : price <= this.#best(false) ? -1 : 0) : 0);
    const print = { seq: index + 1, at, price, volume, side, sided, noLastSale };
    this.desk?.onPrint(this.code, { at, price, volume, side: marked, auction, noLastSale });
    this.volume += volume; this.amount += price * volume;
    this.revision += 1;
    const minute = barMinute(this.hours, at);
    const bar = this.#minute(minute);
    bar.volume += volume; bar.amount += price * volume;
    if (!noLastSale) {
      if (this.open === null) { this.open = price; this.high = price; this.low = price; }
      this.last = price; this.lastAt = at;
      this.high = Math.max(this.high, price); this.low = Math.min(this.low, price);
      if (bar.open === null) { bar.open = price; bar.high = price; bar.low = price; }
      bar.high = Math.max(bar.high, price); bar.low = Math.min(bar.low, price); bar.close = price;
    }
    bar.average = this.volume ? this.amount / this.volume : null;
    this.window.push(print);
    if (this.window.length > 100) this.window.shift();
    this.newTrades.push(print);
    this.#classify(print, minute, bar);
  }

  #minute(minute) {
    let bar = this.minutes.get(minute);
    if (!bar) { bar = { minute, open: null, high: null, low: null, close: null, volume: 0, amount: 0, average: null, flow: emptyFlow() }; this.minutes.set(minute, bar); }
    return bar;
  }

  // Large when it reaches the cutoff alone, or as a member of an attack -- same-side prints close together whose best
  // opposite price never retreats -- that reaches it: then its earlier members turn large too. A print nobody's order made
  // (hasSide) is neither large nor small.
  #classify(print, minute, bar) {
    let kind = 2, reason = 0;
    if (this.cutoff && print.sided) {
      const { rule } = this, size = sizeOf(rule, print), reached = (value) => value >= this.cutoff - 1e-9 * this.cutoff;
      reason = reached(size) ? 1 : 0;
      if (print.side && rule.episode_gap_ms != null) {
        const best = this.#best(print.side > 0), held = this.episode;
        const retreated = held?.best && best && (print.side > 0 ? best < held.best : best > held.best);
        let ep = held;
        if (!ep || ep.side !== print.side || Math.abs(print.at - ep.last) > rule.episode_gap_ms || retreated || print.at - ep.started > rule.episode_max_ms || ep.members.length >= 256) {
          ep = this.episode = { side: print.side, last: print.at, started: print.at, best, large: false, members: [], size: 0 };
        } else if (best) ep.best = best;
        ep.last = Math.max(ep.last, print.at);
        const least = this.cutoff * rule.member_min_fraction, member = size >= least - 1e-9 * least;
        if (member) { ep.size += size; if (ep.members.length && reached(ep.size)) reason |= 4; }
        if (reason && !ep.large) { ep.large = true; for (const prior of ep.members) this.#becomeLarge(prior); }
        if (!member) reason &= 1;
        else { if (ep.large && !reason) reason = 4; ep.members.push({ print, minute }); }
      }
      kind = reason ? 0 : 1;
    }
    print.kind = kind; print.reason = reason;
    addFlow(bar.flow, kind, print.side, print.volume);
    addFlow(this.total, kind, print.side, print.volume);
    if (kind === 0) this.large.push({ print, minute });
    // A print that sets no last sale traded at no price of the market: no 價量 level.
    if (print.noLastSale) return;
    let level = this.ladder.get(print.price);
    if (!level) { level = { price: print.price, volume: 0, flow: emptyFlow() }; this.ladder.set(print.price, level); }
    level.volume += print.volume;
    addFlow(level.flow, kind, print.side, print.volume);
  }

  #becomeLarge({ print, minute }) {
    if (print.kind === 0) return;
    for (const flow of [this.minutes.get(minute).flow, this.total, this.ladder.get(print.price).flow]) {
      addFlow(flow, print.kind, print.side, print.volume, -1);
      addFlow(flow, 0, print.side, print.volume);
    }
    print.kind = 0; print.reason = 4;
    this.large.push({ print, minute });
  }

  // ---------------------------------------------------------------- read out
  summary() {
    const shown = this.indicative ?? this.last, base = this.reference;
    const f = this.facts;
    return {
      current: money(this.last), prev_close: money(base), reference_price: money(base), open: money(this.open), high: money(this.high), low: money(this.low),
      change: shown != null && base ? money(shown - base) : null, change_pct: shown != null && base ? ((shown - base) / base) * 100 : null,
      amplitude: this.high != null && base ? ((this.high - this.low) / base) * 100 : null,
      total_volume: this.volume, total_amount: money(this.amount) * (f.lot || 1), average: this.amount ? money(this.amount / this.volume) : null,
      status: this.indicative != null ? "simtrade" : "live", indicative_price: money(this.indicative),
      limit_up: money(f.limit_up), limit_down: money(f.limit_down), name: f.name, reference_source: "provider",
      price_minute: barMinute(this.hours, this.lastAt),
    };
  }

  bookWire(epochNs) {
    const { book } = this, bookBefore = this.#bookAt(this.nextBook - 2);
    if (!book) return {};
    const diff = (levels, before) => levels.map(([price, volume]) => volume - (before?.find((level) => level[0] === price)?.[1] ?? 0));
    const wire = (levels) => levels.map(([price, volume]) => ({ price: money(price), volume }));
    return {
      bids: wire(book.bids), asks: wire(book.asks), bid_prices: book.bids.map((l) => money(l[0])), bid_volumes: book.bids.map((l) => l[1]),
      ask_prices: book.asks.map((l) => money(l[0])), ask_volumes: book.asks.map((l) => l[1]),
      diff_bid_vol: diff(book.bids, bookBefore?.bids), diff_ask_vol: diff(book.asks, bookBefore?.asks),
      exchange_ts_ns: epochNs(book.at), arrival_ns: epochNs(book.at),
    };
  }

  /** The `seq`-th print as the tape and the trade pages both show it: the side is the source's own (Rust A's `tape_side`). */
  tradeWire({ seq }, epochNs) {
    const [at, price, volume, marked, flag] = this.trades.subarray((seq - 1) * TRADE_WIDTH, seq * TRADE_WIDTH), side = hasSide(flag) ? marked : 0, base = this.reference;
    return { sequence: seq, durable_sequence: seq, ingest_sequence: seq, exchange_ts_ns: epochNs(at), minute: Math.floor(at / 60000),
      price: money(price), change: base ? money(price - base) : null, change_pct: base ? ((price - base) / base) * 100 : null,
      volume, total_volume: this.running[seq - 1], side: side > 0 ? "BUY" : side < 0 ? "SELL" : "NEUTRAL", tick_type: side > 0 ? 1 : side < 0 ? 2 : 0,
      trade_id: `${this.code}-${seq}`, simtrade: false, auction: (flag & AUCTION) !== 0 };
  }

  /** A page of the prints so far, newest first. */
  tradePage(page, size, epochNs) {
    const rows = [];
    let skip = (page - 1) * size;
    for (let i = this.next - 1; i >= 0 && rows.length < size; i -= 1) {
      if (this.trades[i * TRADE_WIDTH + 4] & TRIAL) continue;
      if (skip > 0) { skip -= 1; continue; }
      rows.push(this.tradeWire({ seq: i + 1 }, epochNs));
    }
    return rows;
  }

  /** The record only moves forward, so the minutes are kept in order. */
  orderedMinutes() { return [...this.minutes.values()]; }

  largeWire(epochNs, { from = 0, to = 1440, limit = 300, side = 0 } = {}) {
    return this.large.filter(({ print, minute }) => minute >= from && minute <= to && (!side || print.side === side))
      .sort((a, b) => b.print.seq - a.print.seq).slice(0, limit)
      .map(({ print, minute }) => ({ durable_sequence: print.seq, ingest_sequence: print.seq, trade_id: `${this.code}-${print.seq}`, exchange_ts_ns: epochNs(print.at), minute, time: clockOf(print.at),
        price: money(print.price), volume: print.volume, side: print.side > 0 ? "BUY" : print.side < 0 ? "SELL" : "UNKNOWN", large_reason: print.reason === 4 ? "EPISODE" : "VOLUME" }));
  }

  flowWire(epochNs) {
    const { open: first, close: last, last_continuous: lastContinuous } = this.hours;
    const rows = this.orderedMinutes().filter((bar) => bar.minute >= first);
    const run = emptyFlow(), hours = new Map();
    const net = (flow, kind) => ({ buy: flow[kind * 4], sell: flow[kind * 4 + 1], net: flow[kind * 4] - flow[kind * 4 + 1] });
    const cumulative = () => ({ large: net(run, 0), small: net(run, 1) });
    const series = rows.map((bar) => {
      mergeFlow(run, bar.flow);
      const from = Math.max(first, Math.floor(bar.minute / 60) * 60);
      if (!hours.has(from)) hours.set(from, emptyFlow());
      mergeFlow(hours.get(from), bar.flow);
      return { minute: bar.minute, time: minuteClock(bar.minute), unclassified: bar.flow[8] + bar.flow[9] + bar.flow[10], small: sideWire(bar.flow, 1), large: sideWire(bar.flow, 0), cumulative: cumulative() };
    });
    const whole = flowTotal(run);
    const bucket = (key, from, to, flow) => ({ key, from_minute: from, to_minute: to, opens_session: from === first, closes_session: to === last,
      large: sideWire(flow, 0), total: flowTotal(flow), buy_ratio: flow[0] / whole, sell_ratio: flow[1] / whole, ratio_unit: "decimal_ratio" });
    const classified = sideWire(run, 0).total + sideWire(run, 1).total, share = classified ? sideWire(run, 0).total / classified : null;
    return { market: "STK", availability: "OK", rule_id: this.rule?.rule_id ?? null, sample_count: this.next, cumulative: cumulative(),
      totals: { ...periodWire(run), control: { side: share == null ? null : share >= 0.55 ? "LARGE" : share <= 0.45 ? "SMALL" : "EVEN", large_ratio: share, small_ratio: share == null ? null : 1 - share } },
      minuteSeries: series, hourSeries: whole ? [bucket("all", first, last, run), ...[...hours].map(([from, flow]) => bucket(`m${from}`, from, Math.min(last, Math.floor(from / 60) * 60 + 59), flow))] : [],
      largeOrders: this.largeWire(epochNs), session: "DAY", session_open_minute: first, session_close_minute: lastContinuous, session_closed: false,
      thresholds: { rule_id: this.rule?.rule_id ?? null, threshold_type: this.rule?.threshold_type ?? null, cutoff: this.cutoff, currency: this.rule?.currency ?? null } };
  }

  dayWire() {
    const rows = this.orderedMinutes(), fixed = {}, { open: first, close: last } = this.hours;
    for (const size of [3, 5, 15, 30, 60]) {
      const bars = new Map();
      for (const bar of rows) {
        if (bar.close === null) continue;
        const start = first + Math.floor((Math.min(bar.minute, last) - first) / size) * size, held = bars.get(start);
        if (!held) bars.set(start, { timeframe: `k${size}`, start_minute: start, end_minute: start + size - 1, open: money(bar.open), high: money(bar.high), low: money(bar.low), close: money(bar.close), volume: bar.volume });
        else { held.high = Math.max(held.high, money(bar.high)); held.low = Math.min(held.low, money(bar.low)); held.close = money(bar.close); held.volume += bar.volume; }
      }
      fixed[`k${size}`] = [...bars.values()];
    }
    const figures = { open: money(this.open), high: money(this.high), low: money(this.low), close: money(this.last), volume: this.volume };
    return { session: "DAY", ...figures, daily_bar: figures, reference_price: money(this.reference), fixed_k: fixed, price_volume: this.ladderWire() };
  }

  ladderWire() {
    const totals = periodWire(this.total);
    const buckets = [...this.ladder.values()].sort((a, b) => a.price - b.price).map(({ price, volume, flow }) => ({ price: money(price), volume,
      out: flow[0] + flow[4] + flow[8], in: flow[1] + flow[5] + flow[9], unknown: flow[2] + flow[6] + flow[10], flow: [...flow] }));
    return { complete: true, current_price: money(this.last), flow_fields: FLOW_FIELDS, flow_rule_id: this.rule?.rule_id ?? null, totals: { large: totals.large, small: totals.small, unclassified: totals.unclassified },
      out_volume: totals.buy, in_volume: totals.sell, sample_count: this.next, buckets };
  }

  /** What the product is measured from at `minute`: a US date's own reference from New York's midnight on. */
  referenceAt(minute) { return (isNextDate(this.hours, minute) ? this.facts.next_reference_price : this.reference) || null; }

  /** The change and flow of the last 1／3／5／15／30／60 minutes, and the 1／3／5-minute bar at `now` (ms). A window never
   * reaches back over its session's start; before a print in it, the change is from the reference. */
  windowsWire(now) {
    const { open, close } = this.hours, minute = Math.max(open, Math.min(close, Math.floor(now / 60000))), { start: first, date } = sessionAt(this.hours, minute);
    const rows = this.orderedMinutes().filter((bar) => bar.minute >= first), windows = {}, k = {}, reference = this.referenceAt(minute);
    // The date's own last price: a US stock not traded since New York's midnight has none yet.
    const last = isNextDate(this.hours, minute) && this.lastAt < date * 60000 ? null : this.last ?? this.facts.earlier_close ?? null;
    const change = (base) => (base && last ? ((last - base) / base) * 100 : null);
    for (const size of [1, 3, 5, 15, 30, 60]) {
      const start = minute - size, flow = emptyFlow();
      let base = null;
      for (const bar of rows) {
        if (bar.minute < start) base = bar.close ?? base; else mergeFlow(flow, bar.flow);
      }
      windows[size] = { minutes: size, close: money(last), base_price: money(base ?? reference), change_pct: change(base ?? reference), change_pct_unit: "percent", flow: periodWire(flow), completeness: "COMPLETE" };
    }
    for (const size of [1, 3, 5]) {
      const start = first + Math.floor((minute - first) / size) * size;
      const opened = rows.find((bar) => bar.minute >= start && bar.open !== null)?.open;
      k[size] = { frame_start_minute: start, open: money(opened), change_pct: last ? (opened ? change(opened) : 0) : null };
    }
    return { windows, k, evaluation_minute: minute, volume_compare: this.#volumeCompare(minute, date) };
  }

  /** 量變: the minute just completed against the recorded day before (Rust B's volume_compare); a session that ends in a
   * call auction, one match, compares its last minute at once. `date`: the first minute of the product's date. */
  #volumeCompare(now, date) {
    const { close: last, last_continuous: continuous } = this.hours, minute = now >= last && continuous < last ? last : now - 1;
    if (minute < date) return null;
    const base = this.facts.baseline?.[minute] ?? null, volume = this.minutes.get(minute)?.volume ?? 0;
    return { minute, baseline_minute: minuteClock(minute), volume, baseline_volume: base, change_pct: base > 0 ? (volume / base - 1) * 100 : null, ratio: base > 0 ? volume / base : null, diff: base > 0 ? volume - base : null };
  }
}

/** An index or 台指期: quotes only. */
export class QuoteLine {
  constructor({ code, rows, facts, hours, index }) {
    Object.assign(this, { code, rows, facts, hours, index });
    this.next = 0; this.now = null; this.minutes = new Map(); this.total = null;
  }

  advance(ms) {
    while (this.next < this.rows.length && this.rows[this.next][0] <= ms) {
      const row = this.rows[this.next];
      this.next += 1; this.now = row;
      const minute = barMinute(this.hours, row[0]), price = row[1];
      let bar = this.minutes.get(minute);
      if (!bar) { bar = { minute, open: price, high: price, low: price, close: price, volume: this.index ? null : 0, before: this.total, average: null }; this.minutes.set(minute, bar); }
      bar.high = Math.max(bar.high, price); bar.low = Math.min(bar.low, price); bar.close = price; bar.average = row[6] || null;
      // 台指期's quotes say what each traded; an index's only the day's total, so what its first minute traded is not known.
      if (!this.index) bar.volume += row[8];
      else if (row[5] > 0) { if (bar.before !== null) bar.volume = Math.max(0, row[5] - bar.before); this.total = Math.max(this.total ?? 0, row[5]); }
    }
  }

  summary() {
    const row = this.now, base = this.facts.reference_price;
    const out = { name: this.facts.name, prev_close: money(base), reference_price: money(base), limit_up: money(this.facts.limit_up), limit_down: money(this.facts.limit_down), status: "live", reference_source: "provider" };
    if (!row) return out;
    const [at, current, open, high, low, volume, average, amount] = row;
    Object.assign(out, { current: money(current), open: money(open || null), high: money(high || null), low: money(low || null), change: base ? money(current - base) : null, change_pct: base ? ((current - base) / base) * 100 : null,
      amplitude: high && base ? ((high - low) / base) * 100 : null, total_volume: volume, total_amount: amount, average: average ? money(average) : null, price_minute: barMinute(this.hours, at), price_exchange_ts_ns: String(at) });
    if (this.index) {
      const [up, down, flat, limitUp, limitDown] = row.slice(8);
      Object.assign(out, { advance_count: up, decline_count: down, flat_count: flat, limit_up_count: limitUp, limit_down_count: limitDown });
      if (up != null) out.breadth = { advance: up, decline: down, flat, limit_up: limitUp, limit_down: limitDown };
    }
    return out;
  }

  orderedMinutes() { return [...this.minutes.values()]; }
}
