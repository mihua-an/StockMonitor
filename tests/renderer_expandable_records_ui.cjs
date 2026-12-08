const { makeTempDir } = require("./support/temp_dirs.cjs");
const { fixViewport } = require("./support/fixed_viewport.cjs");
// The expandable record table (core/components/expandable_records.js) in a real Chromium (run with Electron) on the real
// 帳務 page: every expandable table of the page keeps its scrollbar lane (scrollbar-gutter: stable), so opening a stock
// in 個股數據 until its rows scroll changes neither the body's content width nor the title band's (the page shook sideways
// when the scrollbar came and went, user 12-08); a redraw keeps the record's row element (morphInto, not innerHTML); a
// click on a button in the detail does not close the record. Statically: each expandable table of the renderer is drawn
// by the component, none keeps its own expand motion or open set.
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-expandable-records-ui-"));
app.on("window-all-closed", () => {});

function checkSources() {
  const root = path.join(__dirname, "..", "ui", "renderer", "js");
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const owners = ["features/account/stock_stats_view.js", "features/account/daily_pairs_view.js", "features/account/daytrade_view.js",
    "features/account/paper_order_history_view.js", "features/realtime/components/paper_ledger_component.js",
    "core/components/trade_details_component.js"];
  for (const file of owners) {
    const text = read(file);
    if (!text.includes("createExpandableRecords(")) throw new Error(`${file} does not draw its records with the shared component`);
    if (/createExpandMotion\(|expandDetailRowHtml\(/.test(text)) throw new Error(`${file} keeps its own expand motion or detail row`);
  }
  const html = fs.readFileSync(path.join(__dirname, "..", "ui", "renderer", "pages", "account.html"), "utf8");
  for (const wrap of ["account-stock-stats-table-wrap", "account-daily-table-wrap", "account-pair-table-wrap", "account-daytrade-weekday-wrap"]) {
    if (!new RegExp(`${wrap}[^>]*data-expandable-records="1"`).test(html)) throw new Error(`${wrap} is not marked as an expandable record table`);
  }
}

async function scenario(base, accountHtml) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fail = (message) => { throw new Error(message); };
  window.desktopAPI = { networkManifest: { routes: [["/api/", "app_api"]], services: { app_api: { url: "http://app.invalid" } } } };
  const pairs = Array.from({ length: 12 }, (_, i) => ({ id: 70 + i, realized_date: `2026-11-${String(10 + i).padStart(2, "0")}`, market: "台股",
    code: "2344", name: "華邦電", trade_type: "當沖", direction: "空", qty: 2000, buy_price: 142, sell_price: 144, buy_amount: 284000,
    sell_amount: 288000, tax: 432, fee: 229, buy_fee: 115, sell_fee: 114, profit: 3339, roi: 0.0116, buy_ref: "10:00:00",
    sell_ref: "09:10:00", entry_ref: "09:10:00", exit_ref: "10:00:00", entry_minute: 550, hold_period: 50, sort_order: i }));
  window.fetch = async (input) => {
    const url = new URL(String(input?.url || input));
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/pairs")) return json({ ok: true, available: true, items: pairs });
    if (url.pathname === "/api/sources") return json({ source_settings: { enabled_sources: [], sources: {} } });
    return json({ ok: true, items: [] });
  };
  const main = document.querySelector("main");
  main.innerHTML = accountHtml;
  (await import(`${base}js/core/page_frame.js`)).hydratePageFrames(document);
  const show = (view) => document.querySelectorAll(".page-frame-view[data-account-view-panel]").forEach((panel) => {
    const on = panel.dataset.accountViewPanel === view;
    panel.hidden = !on;
    panel.classList.toggle("active", on);
  });
  show("stockStats");
  const { installStandardDataGridSystem } = await import(`${base}js/core/data_grid.js`);
  installStandardDataGridSystem(main);
  const { account } = await import(`${base}js/features/account/account_state.js`);
  const { renderStockStats } = await import(`${base}js/features/account/stock_stats_view.js`);
  const stock = (code, name) => ({ code, name, holding_qty: 0, holding_cost: 0, total_profit: 3339, normal_profit: 0, daytrade_profit: 3339,
    daytrade_win_rate: 1, daytrade_profit_loss_ratio: null, long_profit: null, long_profit_loss_ratio: null, short_profit: 3339,
    short_profit_loss_ratio: null, total_count: 12, avg_trade_profit: 3339, return_rate: 0.0116, win_rate: 1, profit_loss_ratio: null,
    win_count: 12, loss_count: 0, normal_count: 0, daytrade_count: 12, daytrade_return_rate: 0.0116, daytrade_tax: 432, daytrade_fee: 229,
    avg_daytrade_profit: 3339, daytrade_buy_qty: 2000, daytrade_sell_qty: 2000, daytrade_buy_amount: 284000, daytrade_sell_amount: 288000,
    short_count: 12, short_win_rate: 1, avg_short_profit: 3339, short_return_rate: 0.0116, long_count: 0 });
  const analytics = { available: true, stock_stats: [stock("2344", "華邦電"), stock("2330", "台積電"), stock("1802", "台玻")], daily_stats: [], pair_days: [] };
  account.mode = "actual";
  account.market = "台股";
  account.currentView = "stockStats";
  account.dashboard = { analytics: { 台股: analytics } };
  renderStockStats(analytics);
  await wait(200);

  const wrap = document.querySelector(".account-stock-stats-table-wrap");
  // The page gives the card the window's height (this fixture has no page frame): the rows scroll inside it.
  wrap.style.height = "560px";
  await wait(100);
  const bodyScroll = wrap.querySelector(":scope > .standard-data-grid-body-scroll");
  if (!bodyScroll) fail("個股數據 is not a split data grid");
  const geometry = () => ({ content: bodyScroll.clientWidth,
    lastTitle: Math.round(wrap.querySelector(".standard-data-grid-header-table thead th:last-child").getBoundingClientRect().right),
    lastCell: Math.round(bodyScroll.querySelector("tr[data-row-key] > td:last-child").getBoundingClientRect().right) });
  const closed = geometry();
  const row = document.querySelector('tr[data-stock-stat-code="2344"]');
  row.click();
  await wait(1200);   // the open motion and the pairs' read have settled
  if (bodyScroll.scrollHeight <= bodyScroll.clientHeight) fail(`the opened stock does not make the rows scroll (${bodyScroll.scrollHeight} in ${bodyScroll.clientHeight}; wrap ${wrap.getBoundingClientRect().height}; detail ${!!document.querySelector("tr[data-stock-stat-detail]")}): the check proves nothing`);
  const opened = geometry();
  if (JSON.stringify(opened) !== JSON.stringify(closed)) fail(`opening a stock moved the table: ${JSON.stringify(closed)} -> ${JSON.stringify(opened)}`);
  if (getComputedStyle(bodyScroll).scrollbarGutter !== "stable") fail(`個股數據's body keeps no scrollbar lane: ${getComputedStyle(bodyScroll).scrollbarGutter}`);
  if (document.querySelector('tr[data-stock-stat-code="2344"]') !== row) fail("the redraw replaced the stock's row (innerHTML, not morphInto)");

  // A button in the detail (零股／當沖) redraws it, and does not close the stock.
  document.querySelector('button[data-stock-trade-mode="normal"]').click();
  await wait(300);
  if (!row.classList.contains("expanded") || !document.querySelector('tr[data-stock-stat-detail="2344"]')) fail("a button in the detail closed the stock");

  // One at a time: opening another closes the first.
  document.querySelector('tr[data-stock-stat-code="2330"]').click();
  await wait(1200);
  const open = [...document.querySelectorAll("tr[data-stock-stat-code].expanded")].map((r) => r.dataset.stockStatCode);
  if (open.join() !== "2330") fail(`個股數據 opens one stock at a time, open: ${open.join()}`);

  // A replay panel in a detail is filled by its session: a redraw of the table keeps what the session drew in it
  // (dom_morph.js data-morph-own), and a panel for another pair is a new element.
  const { morphInto } = await import(`${base}js/core/dom_morph.js`);
  const { replayPanelHtml } = await import(`${base}js/features/account/pair_replay_view.js`);
  const box = document.createElement("div");
  document.body.appendChild(box);
  const markup = (id, label) => `<p>${label}</p>${replayPanelHtml({ id })}`;
  morphInto(box, markup(7, "a"));
  const panel = box.querySelector("[data-pair-replay-panel]");
  panel.querySelector("[data-replay-tape]").innerHTML = "<span class=drawn>session</span>";
  morphInto(box, markup(7, "b"));
  if (box.querySelector("[data-pair-replay-panel]") !== panel || !panel.querySelector(".drawn")) fail("a table redraw wiped the replay panel its session drew");
  morphInto(box, markup(8, "b"));
  if (box.querySelector("[data-pair-replay-panel]") === panel) fail("another pair's replay reused the old panel");
  box.remove();

  // 每日明細 and 配對明細 keep the lane too, before anything is open.
  const { renderDailyStats, renderPairDetails } = await import(`${base}js/features/account/daily_pairs_view.js`);
  for (const [view, selector, draw] of [["daily", ".account-daily-table-wrap", () => renderDailyStats(analytics)],
    ["pairs", ".account-pair-table-wrap", () => renderPairDetails()]]) {
    show(view);
    draw();
    await wait(100);
    const scroll = document.querySelector(`${selector} > .standard-data-grid-body-scroll`);
    if (!scroll || getComputedStyle(scroll).scrollbarGutter !== "stable") fail(`${view} keeps no scrollbar lane`);
  }
}

app.whenReady().then(async () => {
  try {
    checkSources();
    const win = new BrowserWindow({ show: false, width: 1300, height: 700, webPreferences: { sandbox: false, offscreen: true } });
    await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
    await fixViewport(win, 1300, 700);
    const base = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
    const html = fs.readFileSync(path.join(__dirname, "..", "ui", "renderer", "pages", "account.html"), "utf8");
    await win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(base)}, ${JSON.stringify(html)})`);
    console.log("expandable records ui contract passed");
    app.exit(0);
  } catch (error) {
    console.error("expandable records ui contract FAILED:", error?.message || error);
    app.exit(1);
  }
});
