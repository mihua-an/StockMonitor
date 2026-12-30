// 交易模擬's matching: when and at what price a practice order fills, from the recorded books and prints. The rules are
// Rust B's (native/analysis_runtime/src/paper.rs, docs/system-architecture/11 section 4) written again for the page,
// function by function under the same names; tests/fixtures/paper_matching_cases.json runs through both
// (paper.rs `shared_cases_fill_as_the_simulator_does`, tests/trade_simulator_matching_contract.mjs).
//
// The session's minutes are config/trading_sessions.json's (`hours`, session_hours.js), as Rust B's are its Calendar's.
// Prices are integers (1/10000), times ms of the day, volumes lots, quantities shares. An order: { id, code, side (1 buy,
// -1 sell), lot ("whole" | "odd"), price (null: a market order), qty, tif, state, filled, removed, ahead, entered }.
export const LOT = 1000;
const OPENING = "opening", AUCTION = "auction", CONTINUOUS = "continuous";
const DONE = new Set(["filled", "cancelled", "expired", "rejected"]);
const minuteOf = (ms) => Math.floor(ms / 60000);

export const isDone = (order) => DONE.has(order.state);
export const remaining = (order) => Math.max(0, order.qty - order.filled - order.removed);
const remainingLots = (order) => Math.floor(remaining(order) / LOT + 1e-9);
/** `level` is a price `side` takes at `price`. */
const reaches = (side, price, level) => (side > 0 ? level <= price : level >= price);
/** `a` is strictly better than `b` for `side`'s queue. */
const better = (side, a, b) => (side > 0 ? a > b : a < b);

/** The queue ahead once the book shows `levels` on the order's own side: the volume at its price, never more than before;
 * nobody when the price is empty inside what is shown or better than the best; unknown (`before`) beyond it. */
export function aheadAfterBook(side, price, levels, before) {
  const level = levels.find((l) => l[0] === price);
  if (level) return before === null ? level[1] : Math.min(before, level[1]);
  if (!levels.length) return before;
  return better(side, price, levels[0][0]) || !better(side, levels.at(-1)[0], price) ? 0 : before;
}

const newBook = () => ({ bids: [], asks: [], phase: OPENING, settledAt: null });

export class PaperMatching {
  /** `limitsOf(code)`: the day's official { up, down } (null: none published). `on.fill(order, qty, price, at, reason)`
   * after each fill, `on.finish(order, state, reason, at)` once an order ended, `on.refuse(order, reason)` for a change
   * that came too late. */
  constructor({ hours, limitsOf, on }) {
    this.hours = hours; this.limitsOf = limitsOf; this.on = on;
    this.orders = new Map(); this.pending = []; this.books = new Map(); this.shadow = new Map(); this.entries = 0;
  }

  /** A command on its way to the exchange: it enters at `due`, before anything that happens then or later. */
  submit(order, due) { this.orders.set(order.id, order); this.pending.push({ kind: "new", order, due }); }
  change(kind, order, due, value = null) { this.pending.push({ kind, order, due, value }); }
  busy(order) { return this.pending.some((p) => p.order === order && p.kind !== "new"); }

  #book(code) { if (!this.books.has(code)) this.books.set(code, newBook()); return this.books.get(code); }
  #inAuction(book, minute) {
    if (minute > this.hours.last_continuous) return true;
    return book.phase === OPENING ? minute <= this.hours.open : book.phase === AUCTION;
  }
  #limit(order) { return order.price ?? (order.side > 0 ? this.limitsOf(order.code).up : this.limitsOf(order.code).down) ?? null; }
  #working(code) { return [...this.orders.values()].filter((o) => o.code === code && o.state === "working").sort((a, b) => a.entered - b.entered); }
  #own(order, book) { return order.side > 0 ? book.bids : book.asks; }
  #opposite(order, book) { return order.side > 0 ? book.asks : book.bids; }
  #taken(code, ofAsks) {
    if (!this.shadow.has(code)) this.shadow.set(code, { asks: new Map(), bids: new Map() });
    return this.shadow.get(code)[ofAsks ? "asks" : "bids"];
  }

  // ------------------------------------------------------------------ the market
  /** Commands due by `at` enter: they meet the book as it stood before it. */
  passTime(at) {
    if (!this.pending.length) return;
    const due = this.pending.filter((p) => p.due <= at);
    if (!due.length) return;
    this.pending = this.pending.filter((p) => p.due > at);
    for (const command of due) this.#enter(command, at);
  }

  onBook(code, { at, bids, asks, trial }) {
    this.passTime(at);
    const book = this.#book(code), shown = (levels) => levels.filter(([price, volume]) => price > 0 && volume > 0);
    book.bids = shown(bids); book.asks = shown(asks);
    if (trial) { book.phase = AUCTION; book.settledAt = null; this.#onAuctionBook(code); }
    else if (!this.#inAuction(book, minuteOf(at))) { book.phase = CONTINUOUS; book.settledAt = null; this.#onContinuousBook(code, at); }
    // The first real book of an auction shows what its match left: nothing trades against it before the match has come.
    else if (book.settledAt === null) book.settledAt = at;
    else this.#settleAuction(code, at, false);
  }

  /** A print; one that sets no last sale fills nothing, its price is not where the book traded. */
  onPrint(code, { at, price, volume, side, auction, noLastSale }) {
    this.passTime(at);
    if (noLastSale) return;
    if (auction) { this.#onAuctionMatch(code, price, volume, at); this.#afterAuctionMatch(code, at); }
    else { this.#settleAuction(code, at, true); this.#onTrade(code, price, volume, side, at); }
  }

  /** Whether an auction whose first real book has come matched nothing: a continuous print later than that book says so,
   * anything else only once it is later by more than a print can be. */
  #settleAuction(code, at, ownPrint) {
    const book = this.books.get(code);
    if (!book || book.settledAt === null || at <= book.settledAt + (ownPrint ? 0 : this.hours.late_allowance_ms)) return;
    book.phase = CONTINUOUS; book.settledAt = null;
    if (!this.#inAuction(book, minuteOf(at))) this.#onContinuousBook(code, at);
  }

  /** After an auction's match: the closing one was the last chance; after any other trading is continuous. */
  #afterAuctionMatch(code, at) {
    if (minuteOf(at) >= this.hours.close) { for (const order of this.#working(code)) this.#finish(order, "expired", "收盤未成交", at); return; }
    const book = this.#book(code), settled = book.settledAt !== null;
    book.phase = CONTINUOUS; book.settledAt = null;
    if (settled && !this.#inAuction(book, minuteOf(at))) this.#onContinuousBook(code, at);
  }

  #onAuctionBook(code) {
    const book = this.books.get(code);
    for (const order of this.#working(code)) {
      if (order.lot !== "whole" || order.ahead !== null) continue;
      const limit = this.#limit(order);
      if (limit !== null) order.ahead = aheadAfterBook(order.side, limit, this.#own(order, book), null);
    }
  }

  // ------------------------------------------------------------------ commands
  #enter({ kind, order, value }, at) {
    if (kind === "new") { this.#enterNew(order, at); return; }
    const what = { cancel: "刪單", reduce: "減量", replace: "改價" }[kind];
    if (isDone(order)) { this.on.refuse(order, `${what}失敗`); return; }
    if (kind === "cancel") { this.#finish(order, "cancelled", "刪單", at); return; }
    if (kind === "reduce") {
      if (value >= remaining(order)) this.#finish(order, "cancelled", "減量至 0", at); else order.removed += value;
      return;
    }
    if (order.lot === "whole" && remainingLots(order) < 1) { this.on.refuse(order, "沒有可改價的剩餘數量"); return; }
    const { up, down } = this.limitsOf(order.code);
    if ((up !== null && value > up) || (down !== null && value < down)) { this.on.refuse(order, "價格超出漲跌停，改價失敗"); return; }
    this.on.replace(order, value, at);
    // The same order at its new price, entering again: the back of that price's queue.
    Object.assign(order, { price: value, state: "submitted", ahead: null });
    this.#enterNew(order, at);
  }

  #enterNew(order, at) {
    if (order.state !== "submitted") return;
    this.#settleAuction(order.code, at, false);
    const book = this.#book(order.code), { up, down } = this.limitsOf(order.code);
    if (order.price !== null && ((up !== null && order.price > up) || (down !== null && order.price < down))) { this.#finish(order, "rejected", "價格超出漲跌停", at); return; }
    const limit = this.#limit(order);
    if (limit === null) { this.#finish(order, "rejected", "還沒有今天的官方漲跌停價：不受理市價單", at); return; }
    const auction = this.#inAuction(book, minuteOf(at)), hasBook = book.bids.length > 0 || book.asks.length > 0;
    if (auction && order.tif !== "ROD") { this.#finish(order, "rejected", "集合競價時段只接受 ROD", at); return; }
    if (!hasBook && order.tif !== "ROD") { this.#finish(order, "cancelled", "還沒有今天的五檔：IOC／FOK 取消", at); return; }
    order.state = "working"; order.entered = ++this.entries;
    if (!hasBook) return;
    if (auction) { if (order.lot === "whole") order.ahead = aheadAfterBook(order.side, limit, this.#own(order, book), null); return; }
    if (order.lot === "odd") this.#matchOdd(order, book, at); else this.#matchMarketable(order, book, at, true);
    if (!isDone(order) && order.tif !== "ROD") this.#finish(order, "cancelled", "IOC／FOK 未成交部分取消", at);
  }

  // ------------------------------------------------------------------ fills
  /** A whole-lot order takes the opposite levels its price reaches; what is left rests behind the volume at its price.
   * `entering`: it just arrived; later a book moved into its price, and trades at the order's own. */
  #matchMarketable(order, book, at, entering) {
    const limit = this.#limit(order), levels = this.#opposite(order, book).filter((l) => reaches(order.side, limit, l[0])), taken = this.#taken(order.code, order.side > 0);
    if (entering && order.tif === "FOK" && levels.reduce((sum, [price, volume]) => sum + Math.floor(Math.max(0, volume - (taken.get(price) || 0))), 0) < remainingLots(order)) {
      this.#finish(order, "cancelled", "FOK 無法全部成交", at); return;
    }
    for (const [price, volume] of levels) {
      if (isDone(order)) break;
      const take = Math.min(remainingLots(order), Math.floor(Math.max(0, volume - (taken.get(price) || 0))));
      if (take <= 0) continue;
      taken.set(price, (taken.get(price) || 0) + take);
      this.#fill(order, take * LOT, entering ? price : limit, at, entering ? "吃單" : "穿價");
    }
    if (entering && !isDone(order)) order.ahead = aheadAfterBook(order.side, limit, this.#own(order, book), null);
  }

  /** An odd lot fills whole at the whole-lot book's best opposite price once that reaches its price. */
  #matchOdd(order, book, at) {
    const best = this.#opposite(order, book)[0]?.[0];
    if (best !== undefined && (order.price === null || reaches(order.side, order.price, best))) this.#fill(order, remaining(order), best, at, "零股（依整股價）");
  }

  #onContinuousBook(code, at) {
    const book = this.books.get(code), shadow = this.shadow.get(code);
    // What my orders took and the book no longer shows was traded away by others.
    for (const [taken, shown] of shadow ? [[shadow.asks, book.asks], [shadow.bids, book.bids]] : []) {
      for (const [price, lots] of taken) {
        const kept = Math.min(lots, shown.find((l) => l[0] === price)?.[1] ?? 0);
        if (kept > 0) taken.set(price, kept); else taken.delete(price);
      }
    }
    for (const order of this.#working(code)) {
      if (order.lot === "odd") { this.#matchOdd(order, book, at); continue; }
      const limit = this.#limit(order);
      if (limit === null) continue;
      order.ahead = aheadAfterBook(order.side, limit, this.#own(order, book), order.ahead);
      const facing = this.#opposite(order, book)[0];
      if (facing && reaches(order.side, limit, facing[0])) this.#matchMarketable(order, book, at, false);
    }
  }

  #onTrade(code, price, volume, marked, at) {
    const book = this.#book(code);
    const side = marked || (book.asks.length && price >= book.asks[0][0] ? 1 : book.bids.length && price <= book.bids[0][0] ? -1 : 0);
    const taken = side ? this.shadow.get(code)?.[side > 0 ? "asks" : "bids"] : null;
    if (taken?.has(price)) { const left = taken.get(price) - volume; if (left > 0) taken.set(price, left); else taken.delete(price); }
    const used = new Map();   // one print fills my own orders at one price once, in their queue order
    for (const order of this.#working(code)) {
      if (order.lot === "odd") continue;
      const limit = this.#limit(order);
      if (limit === null) continue;
      // A print beyond the order's price: everything at its price traded first.
      if (better(order.side, limit, price)) { this.#fill(order, remainingLots(order) * LOT, limit, at, "穿價"); continue; }
      // A print at its price from the other side works off the queue ahead.
      if (price !== limit || side !== -order.side || order.ahead === null) continue;
      const ahead = order.ahead, before = used.get(limit) || 0;
      order.ahead = Math.max(0, ahead - volume);
      const lots = Math.min(remainingLots(order), Math.floor(Math.max(0, volume - ahead) - before));
      if (lots > 0) { used.set(limit, before + lots); this.#fill(order, lots * LOT, limit, at, "排隊輪到"); }
    }
  }

  /** An auction's match: better orders fill at it, orders at it from what it leaves after the queue ahead. */
  #onAuctionMatch(code, price, volume, at) {
    let used = 0;
    for (const order of this.#working(code)) {
      const limit = this.#limit(order);
      if (limit === null || !reaches(order.side, limit, price)) continue;
      if (order.lot === "odd") { this.#fill(order, remaining(order), price, at, "集合競價（零股依整股價）"); continue; }
      if (limit !== price) { this.#fill(order, remainingLots(order) * LOT, price, at, "集合競價"); continue; }
      if (order.ahead === null) continue;
      const lots = Math.min(remainingLots(order), Math.floor(Math.max(0, volume - order.ahead) - used));
      order.ahead = Math.max(0, order.ahead - volume);
      if (lots > 0) { used += lots; this.#fill(order, lots * LOT, price, at, "集合競價"); }
    }
  }

  #fill(order, wanted, price, at, reason) {
    const qty = Math.min(wanted, remaining(order));
    if (qty <= 0) return;
    order.filled += qty;
    this.on.fill(order, qty, price, at, reason);
    if (remaining(order) <= 0 || (order.lot === "whole" && remaining(order) < LOT)) this.#finish(order, "filled", "", at);
  }

  #finish(order, state, reason, at) {
    if (isDone(order)) return;
    if (state !== "filled") order.removed += remaining(order);
    order.state = state; order.ahead = null;
    this.on.finish(order, state, reason, at);
  }

  /** The day is over: whatever is still open ends. */
  close(reason, at) {
    this.pending = [];
    for (const order of this.orders.values()) this.#finish(order, "expired", reason, at);
  }
}
