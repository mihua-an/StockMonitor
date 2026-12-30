// What a finished round came to, stock by stock: the trips made, and -- for a stock the user really traded that day --
// the trips really made, and what those entries would have come to under a stop and a target.
import { stepPrice, tickTable } from "../../../market_data/tw_stock_rules.js";
import { stockDay } from "./ledger.js";
import { barMinute } from "./session_hours.js";
import { SCALE, money } from "./units.js";

const TRADE_WIDTH = 6, TRIAL = 1, NO_LAST_SALE = 4;
const units = (price) => Math.round(price * SCALE);
const minuteMs = (clock) => { const [hour, minute] = clock.split(":").map(Number); return (hour * 60 + minute) * 60000; };
const sum = (trips) => trips.reduce((total, trip) => total + trip.profit, 0);

/** When a trade of the ledger, which keeps the minute, was: an entry at the first print at its price in it, an exit at the last. */
function momentOf(tape, clock, price, last) {
  const from = minuteMs(clock), found = [];
  for (let i = 0; i < tape.count; i += 1) {
    const at = tape.trades[i * TRADE_WIDTH];
    if (at >= from + 60000) break;
    if (at >= from && tape.trades[i * TRADE_WIDTH + 1] === price) found.push(at);
  }
  return (last ? found.at(-1) : found[0]) ?? (last ? from : from + 59999);
}

/** The whole day, also after a round ended early: it is over, and what came next is what one wants to see. */
function closesOf(tape) {
  const closes = new Map();
  for (let i = 0; i < tape.count; i += 1) {
    const row = i * TRADE_WIDTH;
    if (!(tape.trades[row + 4] & (TRIAL | NO_LAST_SALE))) closes.set(barMinute(tape.hours, tape.trades[row]), money(tape.trades[row + 1]));
  }
  return [...closes];
}

export class RoundResult {
  constructor(day) {
    this.of = day; this.saved = null;
    const pairs = day.desk.pairs().toSorted((a, b) => a.inAt - b.inAt);
    this.stocks = [...new Set(pairs.map((pair) => pair.code))].map((code) => {
      const { name, tape } = day.stocks.get(code);
      return { code, name, reference: money(tape.reference), closes: closesOf(tape),
        mine: pairs.filter((pair) => pair.code === code).map(({ side, qty, in: entry, out: exit, inAt, outAt, profit, why }) => ({ side, qty, entry: entry, exit: exit, inAt, outAt, profit, why })),
        actual: (day.session.actual[code] || []).map((trip) => ({ side: trip.side, qty: trip.qty, entry: trip.in, exit: trip.out, inAt: momentOf(tape, trip.in_time, units(trip.in), false), outAt: momentOf(tape, trip.out_time, units(trip.out), true), profit: trip.profit })) };
    });
  }

  /** The practice record's round (service/trade_simulator/rounds.py), or null when nothing was filled. */
  get record() {
    return this.stocks.length ? { day: this.of.recorded, stocks: this.stocks.map(({ code, name, mine, actual }) => ({ code, name, count: mine.length, mine: sum(mine), actual: actual.length ? sum(actual) : null })) } : null;
  }

  /** The same entries as really made, out by rule: a stop where the facing quote reaches the line (as 當沖 counts it),
   * a target where the own side's does; neither reached, out as it really was. `stop` and `take` are ticks, 0 for none. */
  byRule(code, { stop, take }) {
    const stock = this.of.stocks.get(code), { books, width, bookCount, depth } = stock.tape, table = tickTable(this.of.session.price_policy, stock.kind), terms = this.of.desk.termsOf(code);
    const line = (price, ticks, direction) => { let at = price; for (let i = 0; i < ticks; i += 1) at = stepPrice(at, direction, table); return units(at); };
    return this.stocks.find((item) => item.code === code).actual.map((trip) => {
      const out = this.#exitOf(trip, stop ? line(trip.entry, stop, -trip.side) : null, take ? line(trip.entry, take, trip.side) : null, { books, width, bookCount, depth });
      const leg = (side, at, price) => ({ id: side, code, side, at, fills: [[trip.qty, units(price)]] });
      return { ...out, profit: stockDay([leg(trip.side, trip.inAt, trip.entry), leg(-trip.side, out.outAt, out.exit)], terms).pairs.reduce((total, pair) => total + pair.profit, 0) };
    });
  }

  #exitOf(trip, lose, win, { books, width, bookCount, depth }) {
    for (let i = 0; i < bookCount; i += 1) {
      const row = i * width, at = books[row];
      if (at <= trip.inAt || books[row + 1]) continue;
      if (at >= trip.outAt) break;
      const bid = books[row + 2], ask = books[row + 2 + depth * 2], own = trip.side > 0 ? bid : ask, facing = trip.side > 0 ? ask : bid;
      if (!own || !facing) continue;
      if (lose !== null && (facing - lose) * trip.side <= 0) return { ...trip, exit: money(own), outAt: at, why: "停損" };
      if (win !== null && (own - win) * trip.side >= 0) return { ...trip, exit: money(own), outAt: at, why: "停利" };
    }
    return trip;
  }
}
