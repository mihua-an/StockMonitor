// One recorded day of the whole market, moved forward in time. Everything read of it comes from what had happened by
// `now`: the tapes and quote lines (tape.js) are advanced record by record, and the practice desk (desk.js) is handed
// every book and print as it happens. What the pages are sent of it is viewer.js's and answers.js's.
//
// It never says which day it is: the whole day is moved back a whole number of weeks into 2001, winter to January and
// summer to July, so the weekdays and the hours between Taipei and New York stay what they were.
import { PracticeDesk } from "./desk.js";
import { endMinute, usHours } from "./session_hours.js";
import { QuoteLine, Tape } from "./tape.js";

const DAY_MS = 86400000, WEEK_MS = 7 * DAY_MS;
// The recorded delay holds the computer's own clock error, so an order's is at most half a second.
const MAX_DELAY_MS = 500, USUAL_DELAY_MS = 100;
const STEP_MS = 100, LONGEST_STEP_MS = 1000;
/** A stock's events of the model speak for as long as the horizon of the prediction. */
const horizonMs = (slot) => Number.parseInt(slot, 10) * 60000;

export const dateAfter = (date, days = 1) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const daysBack = (day, summer) => Math.floor((Date.parse(`${day}T00:00:00Z`) - Date.parse(summer ? "2001-07-09T00:00:00Z" : "2001-01-08T00:00:00Z")) / WEEK_MS) * 7;

export class RecordedDay {
  /** `session`: the day's read (service/trade_simulator/reads.py); `doc`, `trades`, `books`: its files (day_file.py). */
  constructor({ session, doc, trades, books }) {
    this.recorded = session.day; this.session = session;
    // It starts as the market opens, nothing of the session shown yet (the trial matches before it are not recorded), and
    // ends once no closing match can come any more.
    this.hours = session.hours.stock; this.startMs = this.hours.open * 60000; this.endMs = endMinute(this.hours) * 60000;
    this.back = daysBack(session.day, doc.us_summer);
    this.day = this.shown(session.day);
    this.midnight = Date.parse(`${this.day}T00:00:00+08:00`);
    this.now = this.startMs;
    this.speed = 1; this.playing = false; this.ended = false;
    this.listeners = new Set(); this.said = new Map();
    this.#load(doc, trades, books);
    this.#advance(this.startMs - 1);
    this.now = this.startMs;
  }

  /** The date the pages are shown for a recorded one, and back. */
  shown(date) { return dateAfter(date, -this.back); }
  held(date) { return dateAfter(date, this.back); }
  epochNs = (ms) => String(BigInt(this.midnight + ms) * 1000000n);

  #load(doc, trades, books) {
    const pack = (code) => {
      const [at, count, bookAt, bookCount] = doc.tapes[code];
      return { trades: new Int32Array(trades, at * 4, count), books: new Int32Array(books, bookAt * 4, bookCount) };
    };
    const { session } = this;
    this.stocks = new Map(Object.keys(doc.stocks).map((code) => {
      const facts = { ...doc.stocks[code], name: this.nameOf(code), lot: 1000 };
      return [code, { facts, name: facts.name, kind: this.kindOf(code), limits: { up: facts.limit_up ?? null, down: facts.limit_down ?? null },
        delay: Math.min(MAX_DELAY_MS, Math.max(0, facts.delay_ms ?? USUAL_DELAY_MS)), tape: new Tape({ code, ...pack(code), depth: 5, facts, hours: this.hours, rule: session.large_order }) }];
    }));
    this.industries = new Map(session.indexes.filter((item) => doc.idx[item.code]).map((item) => [item.code, item]));
    this.indexes = new Map(Object.entries(doc.idx).map(([code, facts]) => [code, new QuoteLine({ code, rows: doc.quotes[code], facts: { ...facts, name: code === "TAIEX" ? "加權指數" : this.industries.get(code)?.name || code }, hours: session.hours.index, index: true })]));
    this.futures = doc.fut.TXFR1 ? new QuoteLine({ code: "TXFR1", rows: doc.quotes.TXFR1, facts: { ...doc.fut.TXFR1, name: "台指期" }, hours: session.hours.futures, index: false }) : null;
    this.night = doc.night && { ...doc.night, trading_date: this.shown(doc.night.trading_date) };
    // A US stock trades on around 台股's day: its minutes here are the replay's, from where the day file starts it.
    const hours = usHours(session.hours.us, doc.us_shift, doc.us_from, endMinute(this.hours) - 1);
    this.us = new Map(Object.entries(doc.us).map(([code, held]) => {
      const facts = { ...held, name: this.nameOf(code), earlier_close: doc.us_history[code][doc.us_dates[0]].at(-1)?.[4] ?? null };
      return [code, { facts, tape: new Tape({ code, ...pack(code), depth: 10, facts, hours }), history: Object.fromEntries(Object.entries(doc.us_history[code]).map(([date, rows]) => [this.shown(date), rows])) }];
    }));
    this.evening = this.shown(doc.us_dates[0]); this.morning = dateAfter(this.evening);
    this.usRegular = this.shown(doc.us_regular);
    // When each US date's regular session closed: 16:00 New York, 13:00 on a half day (Rust B's, in its state.json).
    this.usCloses = new Map(Object.entries(doc.us_closes).map(([date, minute]) => [this.shown(date), minute]));
    this.usShift = doc.us_shift;   // a Taipei minute plus it is a New York one, summer and winter
    this.events = this.#hidden(doc.events); this.models = doc.models;
    this.missing = this.#missingOf(doc);
    this.desk = new PracticeDesk({ date: this.day, settles: this.shown(doc.settles), stocks: this.stocks, terms: session.terms, pricePolicy: session.price_policy, capital: session.capital, hours: this.hours, ordersFrom: session.hours.orders_from,
      clock: () => this.now, onChange: (revision) => this.onDesk?.(revision) });
    for (const { tape } of this.stocks.values()) tape.desk = this.desk.matching;
  }

  /** The events without their date: its text in the id, and the days in the times. */
  #hidden(events) {
    const moved = BigInt(this.back) * BigInt(DAY_MS) * 1000000n;
    return events.map(([at, event]) => [at, { ...event, trading_date: this.day, name: this.nameOf(event.code), event_id: String(event.event_id).replaceAll(this.recorded, this.day),
      ...(event.triggered_at_ns ? { triggered_at_ns: String(BigInt(event.triggered_at_ns) - moved) } : {}) }]);
  }

  /** What was not recorded of the day, said on the control bar. */
  #missingOf(doc) {
    const usUntil = Math.max(0, ...Object.keys(doc.us).map((code) => { const [at, count] = doc.tapes[code]; return count ? this.us.get(code).tape.trades[count - 6] ?? at : 0; }));
    return [[!doc.fut.TXFR1, "台指期"], [usUntil < 13 * 3600000 + 600000, "13:00 後的美股"], [this.indexes.size < 2, "產業指數"], [!Object.keys(doc.models).length, "模型"],
      [!Object.values(doc.stocks).some((facts) => facts.limit_up), "漲跌停價（不能下市價單）"], [!Object.values(doc.us).some((facts) => facts.reference_price), "美股昨收"]].filter(([lacks]) => lacks).map(([, name]) => name);
  }

  nameOf(code) { return this.session.names[code]?.name || code; }
  kindOf(code) { return this.session.names[code]?.type || "stock"; }

  /** The minute now. */
  get minute() { return Math.floor(this.now / 60000); }

  // ------------------------------------------------------------------ time, forward only
  #advance(ms) {
    for (const { tape } of this.stocks.values()) tape.advance(ms);
    this.desk.matching.passTime(ms);
    for (const line of this.indexes.values()) line.advance(ms);
    this.futures?.advance(ms);
    for (const { tape } of this.us.values()) tape.advance(ms);
    this.now = ms;
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  #tell() { for (const listener of this.listeners) listener(); }

  play() {
    if (this.ended || this.playing) return;
    this.playing = true; this.wall = performance.now();
    this.timer = setInterval(() => {
      const wall = performance.now(), passed = Math.min(LONGEST_STEP_MS, wall - this.wall) * this.speed;
      this.wall = wall;
      this.moveTo(this.now + passed);
    }, STEP_MS);
    this.#tell();
  }
  pause() { this.playing = false; clearInterval(this.timer); this.#tell(); }
  setSpeed(speed) { this.speed = speed; this.#tell(); }

  moveTo(ms) {
    const target = Math.min(this.endMs, Math.max(this.now, ms));
    // Second by second also over a long way: what an order meets is in the order it happened.
    while (this.now < target) this.#advance(Math.min(target, this.now + 1000));
    if (this.now >= this.endMs && !this.ended) this.finish(); else this.#tell();
  }

  /** The round is over: what is open lapses, what is held is closed. */
  finish() {
    if (this.ended) return;
    this.playing = false; clearInterval(this.timer);
    this.desk.close(); this.ended = true;
    this.#tell();
  }

  /** What the tapes gathered for the viewers since the last step was sent. */
  sent() { for (const { tape } of [...this.stocks.values(), ...this.us.values()]) { tape.newTrades = []; tape.bookMoved = false; } }

  // ------------------------------------------------------------------ what the model said
  /** The probabilities that were really made that day, each for as long as it speaks for. The model's name would say
   * when it was trained. */
  signalsOf(code) {
    const rows = this.models[code] || [];
    if (!this.said.has(code)) this.said.set(code, { next: 0, slots: new Map() });
    const said = this.said.get(code);
    for (; said.next < rows.length && rows[said.next][0] <= this.now; said.next += 1) for (const [slot, [probability, , , testOnly]] of Object.entries(rows[said.next][2])) said.slots.set(slot, { probability, testOnly, made: rows[said.next][1] });
    if (!said.slots.size) return {};
    return { model_predictions: Object.fromEntries([...said.slots].map(([slot, { probability, testOnly, made }]) => {
      const live = this.now - made < horizonMs(slot);
      return [slot, { status: live ? "OK" : "EXPIRED", probability: live ? probability : null, ...(live ? {} : { reason: "這段預測的時間過了" }),
        model_id: "recorded", model_version: "recorded", test_only: testOnly, asof: this.epochNs(made), made }];
    })) };
  }

  /** A page of K bars moved back like the day itself; none of its rows is the day's own or later. How far back each
   * timeframe is kept (`horizons`) is counted from today: here it is from the replayed day. */
  shownHistory({ days, bars, next_before: next, horizons, ...answer }, before) {
    const rows = (list) => list.filter((row) => row.trading_date < before).map((row) => ({ ...row, trading_date: this.shown(row.trading_date) }));
    const since = Math.floor((Date.now() - Date.parse(`${this.recorded}T00:00:00+08:00`)) / DAY_MS);
    return { ...answer, ...(days ? { days: rows(days) } : {}), ...(bars ? { bars: rows(bars) } : {}), next_before: next && this.shown(next),
      ...(horizons ? { horizons: Object.fromEntries(Object.entries(horizons).map(([size, date]) => [size, date && dateAfter(this.shown(date), -since)])) } : {}) };
  }
}
