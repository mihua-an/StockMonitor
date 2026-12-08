const { makeTempDir } = require("./support/temp_dirs.cjs");
// 成交明細's rows stay on the row pitch the wheel scrolls by when prints carry the 20 px 漲停/跌停 price box (run with
// Electron). The list measures its pitch once, from the rows it first draws; a page drawn before the limits are known,
// whose rows then take the box, must not grow past that pitch (with 4 px cell padding a box row was 29 px against a
// 27 px pitch, and each wheel detent left the tape a little further off whole rows). Checked for rows drawn with the
// box, and for rows that take it on a later update of the same page. TICK_PITCH_OLD_PADDING=1 puts the old 4 px
// padding back: the check must then fail.
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-tick-limit-pitch-ui-"));
app.on("window-all-closed", () => {});

async function scenario(base, oldPadding) {
  const frames = (n) => new Promise((resolve) => { const step = (left) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve()); step(n); });
  localStorage.clear();
  if (oldPadding) {
    const style = document.createElement("style");
    style.textContent = ".tick-table td { padding-top: 4px; padding-bottom: 4px; }";
    document.head.appendChild(style);
  }
  const { TickDetailsComponent } = await import(`${base}js/core/components/tick_details_component.js`);
  const { EngineReplay } = await import(`${base}js/features/history/engine_replay.js`);
  const main = document.querySelector("main");
  main.style.cssText = "display:flex;gap:12px;padding:12px;background:var(--surface-app)";

  // A read-model view of `rows` (the list reads the trades channel), from the replay engine's own view.
  const engine = new EngineReplay();
  engine.code = "6770";
  engine.replayId = "replay-1";
  engine.spec = { source: "shioaji", market: "STK", code: "6770", trading_date: "2026-12-01", session: "DAY", replay_id: "replay-1" };
  engine.state = () => ({ summary: { prev_close: 55.7 }, trades: [{ price: 55.8, volume: 1, total_volume: 1, tick_type: 1, ingest_sequence: 1, durable_sequence: 1, exchange_ts_ns: "1764560400000000000" }] });
  const seed = engine.tickDetailsViewModel();
  const view = (rows, limitUp, limitDown) => ({
    ...seed, rows, limitUp, limitDown, referencePrice: 55.7, page: 1, pageSize: 100, totalPages: 1,
    marketRead: { ...seed.marketRead, channels: { ...seed.marketRead.channels, trades: { ...seed.marketRead.channels.trades, data: rows } } },
  });
  // A stock locked at 漲停: every print at the limit price, some of them 大單.
  const rows = Array.from({ length: 100 }, (_, i) => ({
    price: 61.2, volume: (i % 7) + 1, total_volume: 1000 - i, change: 5.5, change_pct: 9.87, tick_type: 1, tradeSide: "BUY",
    isLarge: i % 5 === 0, ingest_sequence: 1000 - i, durable_sequence: 1000 - i,
    exchange_ts_ns: String(BigInt(Date.UTC(2026, 11, 1, 3, 37, 0)) * 1_000_000n - BigInt(i) * 1_000_000_000n),
  }));

  const failures = [];
  const check = async (label, pushes) => {
    let push = null;
    const context = {
      mode: "replay",
      symbolStore: { getSelectedSymbol: () => "6770", subscribe: () => () => {} },
      currentTimestamp: { get: () => null, subscribe: () => () => {} },
      dataSource: { invalidate: () => {}, subscribe: (_name, fn) => { push = fn; return () => {}; } },
      services: {},
    };
    const host = document.createElement("section");
    host.style.cssText = "width:160px;height:400px;display:flex;flex-direction:column";
    main.appendChild(host);
    const list = new TickDetailsComponent({ widthScope: "shioaji" });
    list.mount({ host, context });
    for (const vm of pushes) { push(vm); await frames(3); }
    const viewport = host.querySelector(".standard-data-grid-body-scroll");
    const trs = [...viewport.querySelectorAll("tbody tr")];
    const boxes = viewport.querySelectorAll(".tick-details-trade-price.limit-up-price").length;
    const pitch = list.rowSnap.rowHeight;
    const tops = trs.map((tr) => tr.getBoundingClientRect().top);
    const off = tops.slice(1).map((top, i) => top - tops[i]).filter((rendered) => Math.abs(rendered - pitch) > 0.05);
    if (trs.length !== 100 || boxes !== 100) failures.push(`${label}: ${trs.length} rows, ${boxes} limit boxes`);
    else if (off.length) failures.push(`${label}: ${off.length} rows off the ${pitch} px pitch (e.g. ${off[0].toFixed(3)} px)`);
    // One detent moves the first row exactly one row up.
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, deltaMode: 0, wheelDeltaY: -120, bubbles: true, cancelable: true }));
    await frames(3);
    const shifted = trs[1].getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    if (Math.abs(shifted) > 0.5) failures.push(`${label}: after one detent the second row sits ${shifted.toFixed(2)} px from the top`);
    list.destroy();
    host.remove();
  };
  await check("drawn at the limit", [view(rows, 61.2, 50.2)]);
  await check("limit known after the rows", [view(rows, null, null), view(rows, 61.2, 50.2)]);
  return failures;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { sandbox: false, backgroundThrottling: false } });
  await win.loadURL(pathToFileURL(path.join(__dirname, "fixtures", "renderer_ui_geometry.html")).href);
  const base = pathToFileURL(path.join(__dirname, "..", "ui", "renderer") + path.sep).href;
  try {
    const failures = await win.webContents.executeJavaScript(`(${scenario.toString()})(${JSON.stringify(base)}, ${process.env.TICK_PITCH_OLD_PADDING === "1"})`);
    if (failures.length) throw new Error(failures.join("; "));
    console.log("tick details limit row pitch ui contract passed");
    app.exit(0);
  } catch (error) {
    console.error("tick details limit row pitch ui contract FAILED:", error?.message || error);
    app.exit(1);
  }
});
