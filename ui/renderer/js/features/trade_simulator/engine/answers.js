// The API and desktop calls 即時報價 makes, answered from the replayed day. An answer the page needs from the App (the
// K bars before the day, the user's product pages) is read by the main window (`ask`, worker.js); nothing here has an
// address or a credential.
const EVENTS = { "/api/paper-wallet/orders/events": "orders.changed", "/api/paper-wallet/positions/events": "positions.changed", "/api/actual-account/positions/events": "positions.changed" };
const INDEXES = "/api/product-catalog/industry-indexes";

/** Which event a server-sent stream of the desk carries, or null for a path that is no stream. */
export const streamEvent = (path) => EVENTS[path] || null;
/** Whether the stream tells of the practice desk; the actual ledger's never changes here. */
export const streamsDesk = (path) => path.startsWith("/api/paper-wallet/");

export class Answers {
  constructor(day, ask) { this.of = day; this.ask = ask; }

  /** The JSON answer to one API call; undefined for a path 即時報價 does not read. */
  async api(method, path, query, body) {
    const { of } = this, paper = of.desk.answer(method, path, body);
    if (paper) return paper;
    if (path.startsWith(`${INDEXES}/stock/`)) {
      const code = path.split("/").at(-1);
      return { ok: true, code, found: true, index: of.industries.get(of.session.names[code]?.index) || null };
    }
    switch (path) {
      case INDEXES: return { ok: true, items: [...of.industries.values()] };
      case "/api/actual-account/positions": return { ok: true, revision: 1, positions: [] };   // what the user really holds is not part of a practice
      case "/api/status": return { ok: true, broker_status: { daemon_reachable: true, shioaji_connected: true, readiness: { connected: true, market_data_ready: true } } };
      case "/api/futu/status": return { ok: true, readiness: { connected: true, market_data_ready: true, state: "READY" } };
      case "/api/futu/watchlist": return { ok: true, items: [...of.us].map(([code, { facts }], i) => ({ code, name: facts.name, sort_order: i })) };
      case "/api/subscriptions": return { ok: true, instruments: [] };
      case "/api/security-master/search": return { ok: true, items: this.#search(query.get("q")) };
      case "/api/watch-pages": return this.#watchPages();
      case "/api/trade-detail/page": return this.#tradePage(query);
      case "/api/history/kline": return this.#history(query);
      // A practice asks the broker for nothing: the bars are the ones already kept.
      case "/api/history/kline/older": return { ok: true, state: "END" };
      default: return undefined;
    }
  }

  /** One call of window.desktopAPI (simulated_browser.js). */
  async desktop(name, args) {
    if (name === "loadWatchPagesLocal") return this.#watchPages();
    if (name === "searchProductCatalogLocal") return { ok: true, items: this.#search(args[1]) };
    if (name === "productCatalogNames") return { ok: true, revision: 1, items: args[1].map((code) => ({ code, name: this.of.nameOf(code) })) };
    throw new Error(`desktopAPI.${name} is not answered here`);
  }

  /** The K bars before the day, moved back like the day. A US date of the day holds minutes from after 台股's open: only
   * earlier ones are given, the day's own come from its replay. */
  async #history(query) {
    const { of } = this, asked = Object.fromEntries(query), latest = asked.market === "US" ? of.evening : of.day;
    const before = of.held(asked.before && asked.before <= latest ? asked.before : latest);
    return of.shownHistory(await this.ask("kline", { ...asked, before }), before);
  }

  #product(source, code) {
    const { market = "", type = "", industry_name = "" } = this.of.session.names[code] || {};
    return { code, source, name: this.of.nameOf(code), market, type, industry_name };
  }

  #search(text) {
    const wanted = String(text || "").trim().toUpperCase();
    return [...this.of.stocks].filter(([code, { name }]) => code.includes(wanted) || name.toUpperCase().includes(wanted)).map(([code]) => ({ ...this.#product("shioaji", code), type: this.of.kindOf(code) }));
  }

  /** The user's own product pages with what was recorded that day; what is on none of them makes a page of its own. */
  async #watchPages() {
    const held = { shioaji: this.of.stocks, futu: this.of.us }, { pages } = await this.ask("watch-pages"), shown = [];
    for (const page of pages) {
      const codes = (page.codes || []).filter((code) => held[page.source]?.has(code));
      if (codes.length) shown.push({ id: page.id, name: page.name, source: page.source, codes });
    }
    for (const [source, products] of Object.entries(held)) {
      const paged = new Set(shown.filter((page) => page.source === source).flatMap((page) => page.codes)), left = [...products.keys()].filter((code) => !paged.has(code));
      if (left.length) shown.push({ id: `simulator-${source}`, name: "其他", source, codes: left });
    }
    return { ok: true, pages: shown.map((page) => ({ ...page, market: page.source === "futu" ? "us" : "tw", count: page.codes.length, items: page.codes.map((code) => this.#product(page.source, code)) })) };
  }

  #tradePage(query) {
    const { of } = this, code = String(query.get("logical_code") || "").toUpperCase(), tape = of.stocks.get(code)?.tape || of.us.get(code)?.tape;
    if (!tape) return { ok: true, rows: [], page: 1, total_rows: 0, total_pages: 1 };
    const size = Number(query.get("page_size")) || 100, page = Math.max(1, Number(query.get("page")) || 1), total = tape.next;
    return { ok: true, page, page_size: size, total_rows: total, total_pages: Math.max(1, Math.ceil(total / size)), snapshot_watermark: total, identity: { trading_date: query.get("trading_date") || of.day },
      rows: query.get("metadata_only") ? [] : tape.tradePage(page, size, of.epochNs).map((row) => ({ ...row, datetime: new Date(Number(BigInt(row.exchange_ts_ns) / 1000000n) + 8 * 3600000).toISOString().replace("Z", "+08:00") })) };
  }
}
