// 交易模擬's 委託台: the checks, the orders and the practice positions behind /api/paper-wallet, answered in the shapes of
// service/account/paper_orders.py and account_read_service.py, so 模擬帳務 and the order popover work on it unchanged.
// The checks are paper_orders.py `place`'s; matching.js fills the orders, ledger.js keeps what they come to. Everything
// here lives in this round only: no paper order file, no ledger.
import { tickSize, tickTable } from "../../../market_data/tw_stock_rules.js";
import { PaperMatching, isDone, remaining, LOT } from "./matching.js";
import { stockDay, usedLimit } from "./ledger.js";
import { clockOf, money, SCALE } from "./units.js";

const STATE_LABELS = { submitted: "委託中", working: "委託中", filled: "全部成交", cancelled: "已取消", expired: "已失效", rejected: "拒絕" };
const SIDES = { 買進: 1, 賣出: -1 };

export class PracticeDesk {
  /** `stocks`: code -> { name, kind, limits: { up, down }, delay, tape }; `terms`, `pricePolicy`, `capital`: the session
   * read's (service/trade_simulator/reads.py); `hours`: the stocks' session (session_hours.js); `ordersFrom`: the first
   * minute 整股 orders are taken; `clock()`: ms of the replayed day; `onChange(revision)` on every change. */
  constructor({ date, settles, stocks, terms, pricePolicy, capital, hours, ordersFrom, clock, onChange }) {
    Object.assign(this, { date, settles, stocks, terms, pricePolicy, capital, clock, onChange, wholeFromMs: ordersFrom * 60000, openMs: hours.open * 60000, closeMs: hours.close * 60000 });
    this.orders = []; this.revision = 1; this.sequence = 0; this.days = new Map();
    this.matching = new PaperMatching({ hours, limitsOf: (code) => this.stocks.get(code).limits, on: {
      fill: (order, qty, price, at, reason) => { order.fills.push({ qty, price, at, reason }); this.days.delete(order.code); this.#changed(); },
      finish: (order, _state, reason) => { order.reason = reason; if (reason) order.messages.push(reason); this.#changed(); },
      refuse: (order, reason) => { order.messages.push(`委託${STATE_LABELS[order.state]}，${reason}`); this.#changed(); },
      replace: (order, price, at) => { order.changes.push({ at, from: order.price, to: price }); this.#changed(); },
    } });
  }

  #changed() { this.revision += 1; this.onChange?.(this.revision); }

  // ------------------------------------------------------------------ placing and changing
  place({ code: asked, side: sideName, qty, price_type: priceType = "limit", price, reserve_price: reserve, tif = "ROD" }) {
    const code = String(asked || "").trim().toUpperCase(), stock = this.stocks.get(code), side = SIDES[sideName], shares = Number(qty), now = this.clock();
    if (!stock) throw new Error("這一天沒有這檔股票");
    if (!side) throw new Error("買賣別必須是買進或賣出");
    if (!Number.isInteger(shares) || shares <= 0) throw new Error("數量必須是正整數股");
    if (shares >= LOT && shares % LOT) throw new Error("一筆委託是整股（1,000 股的倍數）或零股（1～999 股），要分成兩筆");
    const lot = shares < LOT ? "odd" : "whole", from = lot === "odd" ? this.openMs : this.wholeFromMs;
    if (now < from || now >= this.closeMs) throw new Error(`${lot === "odd" ? "盤中零股" : "整股"}委託時間是 ${clockOf(from).slice(0, 5)}～${clockOf(this.closeMs).slice(0, 5)}`);
    if (tif !== "ROD" && now < this.openMs) throw new Error("開盤前的集合競價只接受 ROD");
    const limit = priceType === "limit" ? this.#checkedPrice(stock, price) : null;
    if (limit === null && !(Number(reserve) > 0)) throw new Error("市價單要帶漲停（買）或跌停（賣）價格作為預扣");
    const order = { id: `P${String(++this.sequence).padStart(4, "0")}`, code, side, lot, price: limit, qty: shares, tif, state: "submitted", filled: 0, removed: 0, ahead: null, entered: 0,
      placedAt: now, reserve: limit ?? Math.round(Number(reserve) * SCALE), fills: [], reason: "", messages: [], changes: [] };
    this.#checkFunds(order);
    this.orders.push(order);
    this.matching.submit(order, now + stock.delay);
    this.#changed();
    return { ok: true, order: this.view(order) };
  }

  #checkedPrice(stock, price) {
    if (!(Number(price) > 0)) throw new Error("價格必須大於 0");
    const scaled = Math.round(Number(price) * SCALE), tick = tickSize(price, tickTable(this.pricePolicy, stock.kind));
    if (tick && scaled % Math.round(tick * SCALE)) throw new Error(`價格 ${price} 不在升降單位 ${tick} 上`);
    return scaled;
  }

  /** The day's fills in time order, then every open order as if what is left of it had filled now (委託預扣). */
  #reserved(added = null, replaced = null) {
    const filled = this.orders.flatMap((o) => o.fills.map((f) => ({ code: o.code, side: o.side, qty: f.qty, price: f.price, at: f.at }))).sort((a, b) => a.at - b.at);
    const open = [...this.orders.filter((o) => o !== replaced && !isDone(o)), ...(added ? [added] : [])].map((o) => ({ code: o.code, side: o.side, qty: remaining(o), price: o.reserve }));
    return usedLimit([...filled, ...open.filter((t) => t.qty > 0)]);
  }

  #checkFunds(order, replaced = null) {
    const { used, last, violation } = this.#reserved(order, replaced), { limit } = this.capital;
    if (violation) throw new Error(violation);
    // An order that only closes what is open takes no 額度: the limit never refuses it.
    if (limit > 0 && last > 0 && used > limit) throw new Error(`每日交易額度 ${limit.toLocaleString("en-US")} 不足：含委託中的單已用 ${Math.round(used).toLocaleString("en-US")}`);
  }

  #open(id) {
    const order = this.orders.find((o) => o.id === id);
    if (!order) throw new Error("找不到這筆委託");
    if (isDone(order)) throw new Error(`委託已${STATE_LABELS[order.state]}`);
    return order;
  }
  #send(kind, order, value = null) { this.matching.change(kind, order, this.clock() + this.stocks.get(order.code).delay, value); this.#changed(); return { ok: true, order: this.view(order) }; }
  cancel(id) { return this.#send("cancel", this.#open(id)); }
  reduce(id, qty) { const order = this.#open(id), shares = Number(qty); if (!Number.isInteger(shares) || shares <= 0) throw new Error("數量必須是正整數股"); return this.#send("reduce", order, shares); }
  replace(id, price) {
    const order = this.#open(id), value = this.#checkedPrice(this.stocks.get(order.code), price);
    this.#checkFunds({ ...order, reserve: value }, order);
    return this.#send("replace", order, value);
  }

  /** The round ends: open orders lapse and what is held is closed at the best price facing it, the last price after the close. */
  close() {
    const now = this.clock(), closed = now >= this.closeMs;
    this.matching.close("收盤未成交", now);
    for (const code of new Set(this.orders.map((o) => o.code))) {
      const held = this.stockDay(code).position;
      if (!held) continue;
      // The closing match may have come after the session's last minute (13:33): what it filled is closed no earlier.
      const { tape } = this.stocks.get(code), at = closed ? Math.max(this.closeMs, tape.lastAt) : now, book = closed ? null : tape.book, facing = (held.side > 0 ? book?.bids : book?.asks)?.[0]?.[0];
      this.orders.push({ id: `P${String(++this.sequence).padStart(4, "0")}`, code, side: -held.side, lot: held.qty < LOT ? "odd" : "whole", price: null, qty: held.qty, tif: "ROD", state: "filled", filled: held.qty, removed: 0, ahead: null, entered: 0,
        placedAt: at, reserve: 0, fills: [{ qty: held.qty, price: facing || tape.last, at, reason: "結束時平倉" }], reason: "", messages: [], changes: [], why: "結束時平倉" });
      this.days.delete(code);
    }
    this.#changed();
  }

  // ------------------------------------------------------------------ what the trades come to
  stockDay(code) {
    if (!this.days.has(code)) {
      const trades = this.orders.filter((o) => o.code === code && o.fills.length).map((o) => ({ id: o.id, code, side: o.side, at: o.fills[0].at, why: o.why, fills: o.fills.map((f) => [f.qty, f.price]) }));
      this.days.set(code, stockDay(trades, this.termsOf(code)));
    }
    return this.days.get(code);
  }
  termsOf(code) { return this.terms[this.stocks.get(code).kind] || this.terms.stock; }
  get traded() { return [...new Set(this.orders.filter((o) => o.fills.length).map((o) => o.code))]; }
  pairs() { return this.traded.flatMap((code) => this.stockDay(code).pairs); }

  // ------------------------------------------------------------------ the answers (paper_account_api's shapes)
  view(o) {
    const gross = o.fills.reduce((sum, f) => sum + f.qty * money(f.price), 0);
    const label = !isDone(o) && this.matching.busy(o) ? "刪改中" : o.state === "working" && o.filled ? "部分成交" : STATE_LABELS[o.state];
    return { order_id: o.id, trading_date: this.date, created_at: clockOf(o.placedAt), code: o.code, name: this.stocks.get(o.code).name, side: o.side > 0 ? "買進" : "賣出", lot: o.lot,
      price_type: o.price === null ? "market" : "limit", price: money(o.price), tif: o.tif, qty: o.qty, filled: o.filled, unfilled: isDone(o) ? 0 : remaining(o),
      avg_price: o.filled ? Math.round((gross / o.filled) * SCALE) / SCALE : null, state: o.state, state_label: label, reason: o.reason, messages: [...o.messages],
      price_changes: o.changes.map((c) => ({ time: clockOf(c.at), from: money(c.from), to: money(c.to) })), matcher_silent: false, final: isDone(o), steps: [],
      fills: o.fills.map((f, i) => ({ fill_id: `${o.id}-F${i + 1}`, qty: f.qty, price: money(f.price), reason: f.reason, time: clockOf(f.at) })) };
  }

  #positions() {
    return this.traded.flatMap((code) => {
      const held = this.stockDay(code).position;
      return held ? [{ market: "台股", code, name: this.stocks.get(code).name, qty: held.side * held.qty, avg_cost: held.average, cost_amount: held.cost, closing_terms: this.termsOf(code).ordinary }] : [];
    });
  }

  #pair(p, i) {
    const long = p.side > 0, invested = long ? p.buy : p.sell, at = (ms) => clockOf(ms), [buyAt, sellAt] = long ? [p.inAt, p.outAt] : [p.outAt, p.inAt];
    return { id: i + 1, code: p.code, name: this.stocks.get(p.code).name, qty: p.qty, market: "台股", trade_type: "當沖", direction: long ? "多" : "空", buy_price: long ? p.in : p.out, sell_price: long ? p.out : p.in,
      buy_amount: p.buy, sell_amount: p.sell, buy_fee: p.buyFee, sell_fee: p.sellFee, fee: p.buyFee + p.sellFee, tax: p.tax, profit: p.profit, roi: (p.profit / invested) * 100,
      buy_ref: at(buyAt).slice(0, 5), sell_ref: at(sellAt).slice(0, 5), buy_time: at(buyAt), sell_time: at(sellAt), realized_date: this.date };
  }

  #capital() {
    const net = this.traded.reduce((sum, code) => sum + this.stockDay(code).cash, 0);
    const { limit, principal } = this.capital;
    return { principal, remaining_with_orders: limit > 0 ? limit - Math.round(this.#reserved().used) : null, pending: this.traded.length && this.settles ? [{ settlement_date: this.settles, amount: net }] : [],
      price_policy: this.pricePolicy, trade_terms: Object.fromEntries(Object.entries(this.terms).map(([kind, { ordinary }]) => [kind, ordinary])) };
  }

  /** The answer to one /api/paper-wallet call, or undefined for a path that is not the practice desk's. */
  answer(method, path, body) {
    if (path === "/api/paper-wallet/positions") return { ok: true, revision: this.revision, positions: this.#positions() };
    if (path === "/api/paper-wallet/day") return { ok: true, date: this.date, pairs: this.pairs().sort((a, b) => b.outAt - a.outAt).map((p, i) => this.#pair(p, i)) };
    const orders = "/api/paper-wallet/orders";
    if (path !== orders && !path.startsWith(`${orders}/`)) return undefined;
    const [, id, action] = path.slice(orders.length).split("/");
    if (method === "GET") {
      if (!id) return { ok: true, trading_date: this.date, revision: this.revision, matcher: {}, orders: this.orders.map((o) => this.view(o)) };
      if (id === "fills") return { ok: true, trading_date: this.date, fills: [] };
      return id === "funds" ? { ok: true, trading_date: this.date, capital: this.#capital() } : undefined;
    }
    const act = !id ? () => this.place(body || {}) : { cancel: () => this.cancel(id), reduce: () => this.reduce(id, body?.qty), replace: () => this.replace(id, body?.price) }[action];
    if (!act) return undefined;
    try { return act(); } catch (error) { return { ok: false, error: error.message }; /* not an error: the desk refused the order; the ticket shows why */ }
  }
}
