const { makeTempDir } = require("./support/temp_dirs.cjs");
// 個股走勢's timeframes in a real Chromium (run with Electron), Shioaji's and Futu's surface on fake views: the buttons
// stand between the header's name and price and open over it without leaving a narrow pane; 走勢 reads the newest
// minute, a K 棒 timeframe draws candles in the line's place and reads the focused bar; every pane keeps its own choice;
// 加權走勢 in the same slot has none; a US date rolling over keeps the day that ended; a saved screen's 技術分析 tab is
// 個股走勢. TREND_TIMEFRAMES_UI_SHOT=<png path prefix> saves pictures.
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-trend-timeframes-ui-"));
app.on("window-all-closed", () => {});

async function scenario(base) {
  const fail = (message) => { throw new Error(message); };
  const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
  const picture = async (name) => { if (globalThis.takeShot) { await settle(150); await globalThis.takeShot(name); } };
  const { TrendChartComponent } = await import(`${base}js/core/components/trend_chart_component.js`);
  const { trendTimeframes } = await import(`${base}js/features/realtime/trend_timeframes.js`);
  const { withMarketRead } = await import(`${base}js/core/market_read_adapters.js`);

  // --- a saved screen: the 技術分析 tab is 個股走勢 now -------------------------------------------------------------------
  const pane = (id, size, ...ids) => ({ kind: "pane", id, size, componentIds: ids, activeComponentId: ids.at(-1) });
  localStorage.setItem("monitorScreenLayouts", JSON.stringify({ activeId: "mine", items: [{ id: "mine", name: "我的", tree:
    { kind: "split", id: "s", dir: "row", size: 1, children: [pane("a", 0.4, "stockTrend", "technicalAnalysis"), pane("b", 0.6, "orderbook")] } },
  { id: "other", name: "另一個", tree: pane("c", 1, "priceFlow", "technicalAnalysis") }] }));
  const layouts = await import(`${base}js/features/layouts/screen_layouts.js`);
  layouts.screenLayouts();
  const saved = JSON.parse(localStorage.getItem("monitorScreenLayouts"));
  if (JSON.stringify(saved).includes("technicalAnalysis")) fail("a saved screen still has the 技術分析 tab");
  const trees = saved.items.map((item) => item.tree);
  if (trees[0].children[0].componentIds.join() !== "stockTrend" || trees[0].children[0].activeComponentId !== "stockTrend") fail(`the first screen: ${JSON.stringify(trees[0])}`);
  if (trees[1].componentIds.join() !== "priceFlow,stockTrend" || trees[1].activeComponentId !== "stockTrend") fail(`the other screen: ${JSON.stringify(trees[1])}`);

  // --- fake views ---------------------------------------------------------------------------------------------------
  const dates = ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22"];
  function fakeService({ first, count, date, live = true, price = 100 }) {
    const bars = (k, shift) => {
      const out = [];
      for (let start = first; start < first + count; start += k) {
        const open = price + shift + Math.sin(start / 21) * 4, close = price + shift + Math.sin((start + k) / 21) * 4;
        out.push([start, open, Math.max(open, close) + 0.6, Math.min(open, close) - 0.6, close, 40 + (start % 17) * 6]);
      }
      return out;
    };
    const fixed = (k) => bars(k, 0).map(([start_minute, open, high, low, close, volume]) => ({ start_minute, end_minute: start_minute + k - 1, open, high, low, close, volume }));
    const daily = (shift) => ({ open: price + shift, high: price + shift + 5, low: price + shift - 5, close: price + shift + 2, volume: 9000 });
    const state = () => ({ trend: bars(1, 0).map(([minute, open, high, low, close, minute_volume]) => ({ minute, open, high, low, close, minute_volume })),
      day: { daily_bar: daily(0), fixed_k: Object.fromEntries([3, 5, 15, 30, 60].map((k) => [`k${k}`, fixed(k)])) } });
    const service = {
      live, date, listeners: new Set(), subscribed: 0, requests: [],
      key: (code) => (code ? `${code}|${service.date}` : ""), sessionDate: () => service.date, onKeyChange: () => () => {},
      history: async ({ resolution, before }) => {
        const older = dates.filter((day) => day < before);
        if (resolution === "day") return { bars: older.map((day, index) => ({ trading_date: day, ...daily(index - 6) })), next_before: null };
        return { days: older.map((day, index) => ({ trading_date: day, frames: Object.fromEntries([1, 3, 5, 15, 30, 60].map((k) => [String(k), bars(k, index - 6)])) })), next_before: null };
      },
      subscribe(code, listener) { service.subscribed += 1; service.listeners.add(listener); listener(state()); return () => { service.subscribed -= 1; service.listeners.delete(listener); }; },
      downloadOlder: async (code, before) => { service.requests.push({ code, before }); return { state: "END", startDate: "" }; },
    };
    return service;
  }
  const context = () => ({ mode: "live", id: "live:realtime", services: {},
    dataSource: { subscribe: () => () => {}, invalidate() {}, get: () => null },
    symbolStore: { getSelectedSymbol: () => "2330", subscribe: () => () => {} } });
  const start = Date.parse("2026-12-23T09:00:00+08:00");
  const points = Array.from({ length: 120 }, (_, i) => ({ time: `${String(9 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`, timestamp: new Date(start + i * 60000 + 8 * 3600000).toISOString().replace("Z", "+08:00"), minute: 540 + i, price: 1090 + Math.sin(i / 9) * 8, minute_volume: 10 + i }));
  points.at(-1).price = 1105.5;
  points.push({ minute: 660, time: "11:00", timestamp: "2026-12-23T11:00:00+08:00", price: null });
  let revision = 0;
  const stockVm = (extra = {}) => withMarketRead({ presentationRevision: revision += 1, points, displayName: "台積電", displayCode: "2330", symbol: "2330",
    currentPrice: 1105.5, prevClose: 1090, stockInfo: { open: 1092, high: 1110, low: 1088, prevClose: 1090 },
    metrics: { limitUp: 1199, limitDown: 981, change: 15.5, changePct: 1.42, amplitude: 2.02 }, options: { adapterType: "equity" }, ...extra });

  const main = document.querySelector("main");
  main.innerHTML = `<div style="display:flex;gap:8px;width:1240px;height:440px">
    ${["one", "two", "futu"].map((id) => `<div id="${id}" style="flex:0 0 ${id === "two" ? 340 : 430}px;min-width:0;overflow:hidden;height:100%;display:flex;flex-direction:column"></div>`).join("")}</div>`;
  let opened = null;
  window.desktopAPI = { ...(window.desktopAPI || {}), detachedWindows: { technicalWindow: {} }, openDetachedView: async (descriptor) => { opened = descriptor; } };

  const service = fakeService({ first: 540, count: 120, date: "2026-12-23", price: 1090 });
  const make = (id) => {
    const host = document.getElementById(id);
    const surface = new TrendChartComponent({ dataKey: "stockTrend", variant: "stock", overlayToolbar: false,
      timeframes: (owner) => trendTimeframes(owner, { service, popout: true }) });
    surface.mount({ host, context: context(), hydrate: false, slotId: `slot-${id}` });
    surface.update(stockVm());
    return { host, surface };
  };
  const one = make("one"), two = make("two");
  const role = (at, name) => at.host.querySelector(`[data-role="${name}"]`);
  const text = (at) => role(at, "ta-ohlcv").textContent;
  const pick = async (at, key) => { at.host.querySelector(`[data-role="trend-timeframe"] [data-pick="${key}"]`).click(); await settle(); };
  await settle();

  // The buttons: between name and price, 走勢 then 1分 to 月.
  const keys = [...one.host.querySelectorAll('[data-role="trend-timeframe"] [data-pick]')].map((node) => node.dataset.pick).join();
  if (keys !== "trend,1,3,5,15,30,60,D,W,M") fail(`the timeframes: ${keys}`);
  const order = [...one.host.querySelector(".product-quote-header").children].map((node) => node.className);
  const at = order.findIndex((name) => name.includes("trend-timeframes"));
  if (!(at > 0) || !order[at + 1]?.includes("product-quote-center")) fail(`the header's order: ${order}`);

  // 走勢: the newest minute that has a price.
  if (!/^10:59.*1105\.50.*15\.50.*1\.42%.*量 129$/.test(text(one))) fail(`走勢's row: ${text(one)}`);
  if (!one.surface.manager) fail("走勢 draws the line");
  if (service.subscribed) fail("走勢 holds no candle view");
  await picture("line");

  // K 棒: candles in the line's place; the other pane stays.
  await pick(one, "5");
  if (one.surface.manager) fail("the line chart runs behind the candles");
  if (service.subscribed !== 1) fail(`one candle view: ${service.subscribed}`);
  if (!/^開.*高.*低.*收.*量/.test(text(one))) fail(`K 棒's row: ${text(one)}`);
  const canvases = [...one.host.querySelectorAll(".trend-chart-stage canvas")].filter((node) => node.getBoundingClientRect().width > 1);
  if (canvases.length !== 1 || canvases[0].dataset.role !== "ta-canvas") fail(`one canvas shows: ${canvases.map((node) => node.className)}`);
  if (role(two, "ta-canvas") || !two.surface.manager) fail("a pane's timeframe is its own");
  role(one, "ta-popout").click(); await settle();
  if (opened?.componentId !== "technicalWindow" || opened.symbol !== "2330") fail(`the detached window: ${JSON.stringify(opened)}`);
  const line = text(one);
  one.surface.update(stockVm({ currentPrice: 1106 })); await settle();
  if (text(one) !== line || service.subscribed !== 1 || one.surface.manager) fail("a frame keeps the candles");
  await picture("candles");
  await pick(two, "D");
  await picture("two-panes");
  const stored = JSON.parse(localStorage.getItem("stockTrendTimeframes"));
  if (JSON.stringify(Object.values(stored)) !== '["5","D"]') fail(`stored per pane: ${JSON.stringify(stored)}`);
  if (localStorage.getItem("technicalAnalysisTimeframeV1") !== null) fail("the detached window's own timeframe is not touched");

  // 加權走勢 in the same slot has no timeframes; back on 個股走勢 the pane's own is there.
  one.surface.reconfigure({ dataKey: "marketTrend", variant: "market" }); await settle();
  if (role(one, "trend-timeframe") || role(one, "ta-canvas") || service.subscribed !== 1) fail("加權走勢 has no timeframes");
  one.surface.reconfigure({ dataKey: "stockTrend", variant: "stock" });
  one.surface.update(stockVm()); await settle();
  if (!role(one, "ta-canvas") || service.subscribed !== 2) fail("個股走勢 comes back on its own timeframe");
  await pick(one, "trend");
  if (!one.surface.manager || role(one, "ta-canvas") || role(one, "ta-popout") || !text(one).startsWith("10:59")) fail(`back on 走勢: ${text(one)}`);

  // A remount: the pane's own timeframe, one set of buttons.
  two.surface.destroy();
  if (service.subscribed) fail("a destroyed pane holds a view");
  const again = make("two"); await settle();
  if (again.host.querySelectorAll('[data-role="trend-timeframe"]').length !== 1 || !role(again, "ta-canvas")) fail("a remount shows the pane's timeframe once");

  // --- Futu ----------------------------------------------------------------------------------------------------------
  const us = fakeService({ first: 570, count: 200, date: "2026-12-23", price: 230 });
  const futuHost = document.getElementById("futu");
  const futu = { host: futuHost, surface: new TrendChartComponent({ manual: true, variant: "us-stock", timeframes: (owner) => trendTimeframes(owner, { service: us }) }) };
  futu.surface.mount({ host: futuHost, context: { mode: "live", services: {} }, hydrate: false, slotId: "slot-futu" });
  const usVm = () => withMarketRead({ points: points.slice(0, 5), symbol: "US.AAPL", displayCode: "AAPL", displayName: "AAPL", prevClose: null, options: { adapterType: "equity" } });
  futu.surface.update(usVm()); await settle();
  if (!text(futu).includes("--")) fail(`no 昨收, no 漲跌: ${text(futu)}`);
  await pick(futu, "60");
  if (!/開.*量/.test(text(futu)) || role(futu, "ta-popout")) fail(`Futu's K 棒: ${text(futu)}`);
  // The New York date moves on: the day that ended stays in front of the new one, once.
  us.date = "2026-12-24";
  futu.surface.update(usVm()); await settle();
  const timeframes = [...futu.host.querySelectorAll("[data-pick]")].length;
  if (timeframes !== 10) fail(`Futu's buttons: ${timeframes}`);
  await picture("futu");
  const root = futu.host.querySelector(".trend-chart");
  if (root.dataset.taKey !== "US.AAPL|2026-12-24") fail(`the candles follow the date: ${root.dataset.taKey}`);
  const candles = futu.surface.timeframes.candles;
  const daysShown = () => [...new Set(candles.chart.bars.map((bar) => bar.key.slice(0, 10)))];
  if (daysShown().slice(-2).join() !== "2026-12-23,2026-12-24") fail(`the ended day stays: ${daysShown()}`);
  await pick(futu, "D");
  if (daysShown().slice(-3).join() !== "2026-12-22,2026-12-23,2026-12-24") fail(`D: ${daysShown()}`);
  // A view read again names no date for a moment: what is on screen stays.
  const key = us.key; us.key = () => "";
  futu.surface.update(usVm()); await settle();
  if (daysShown().at(-1) !== "2026-12-24") fail("a view being read again cleared the candles");
  us.key = key;

  window.__trendTimeframes = [one.surface, again.surface, futu.surface];
  // Where the narrow pane's picker is: the pointer opens it.
  const box = again.host.querySelector('[data-role="trend-timeframe"]').getBoundingClientRect();
  return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
}

// Opened under the pointer: every button shows, inside the pane and on top of what is beside it.
function openedPicker() {
  const host = document.getElementById("two");
  const pane = host.getBoundingClientRect();
  return [...host.querySelectorAll('[data-role="trend-timeframe"] [data-pick]')].filter((node) => {
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return box.width < 12 || box.right > pane.right || hit !== node;
  }).map((node) => `${node.dataset.pick}:${JSON.stringify(node.getBoundingClientRect())}`);
}

function finish() {
  for (const surface of window.__trendTimeframes) surface.destroy();
  return document.querySelectorAll('[data-role="trend-timeframe"], [data-role="ta-canvas"], [data-role="ta-ohlcv"]').length;
}

app.whenReady().then(async () => {
  const shot = process.env.TREND_TIMEFRAMES_UI_SHOT || "";
  const win = new BrowserWindow({ show: false, width: 1260, height: 480, webPreferences: { sandbox: false, offscreen: true } });
  await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
  const base = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
  const errors = [];
  win.webContents.on("console-message", (details) => { if (details.level === "error" || details.level === 3 || details.level === "warning") if (!details.message.includes("Electron Security Warning")) errors.push(details.message); });
  const save = async (name) => fs.writeFileSync(`${shot}-${name}.png`, (await win.webContents.capturePage()).toPNG());
  if (shot) {
    win.webContents.on("page-title-updated", async (event, title) => {
      if (!title.startsWith("shot:")) return;
      await save(title.slice(5));
      await win.webContents.executeJavaScript("globalThis.shotDone?.()");
    });
    await win.webContents.executeJavaScript(`globalThis.takeShot = (name) => new Promise((resolve) => { globalThis.shotDone = resolve; document.title = "shot:" + name; }); 0`);
  }
  try {
    const at = await win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(base)})`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: at.x, y: at.y });
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (shot) await save("narrow-open");
    const covered = await win.webContents.executeJavaScript(`(${openedPicker.toString()})()`);
    if (covered.length) throw new Error(`the opened picker in a narrow pane: ${covered}`);
    const left = await win.webContents.executeJavaScript(`(${finish.toString()})()`);
    if (left) throw new Error(`${left} nodes left behind`);
    if (errors.length) throw new Error(`the page warned: ${errors.join("\n")}`);
    console.log("trend timeframes ui contract passed");
    app.exit(0);
  } catch (error) {
    console.error("trend timeframes ui contract FAILED:", error?.message || error, errors.join("\n"));
    app.exit(1);
  }
});
