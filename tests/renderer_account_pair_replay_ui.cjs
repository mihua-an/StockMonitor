// 帳務 配對回放 in Chromium (run with Electron), on 帳務中心's own page and a fake app_api: an open 當沖 pair's 回放 opens the
// replay under its card as its own two rows of three cards -- 走勢資訊｜買賣報價｜成交明細, 技術分析｜價量｜大單流向 (使用者
// 11-03) -- not 歷史回放's components, 走勢資訊 overlaying 加權、個股 and 產業指數 (the day's stored indexes from app_api), and
// the play bar under them (the day's seconds, 播放, 1/2/5/10x). There is no Market Runtime here: the cards say the replay
// is being opened (renderer_pair_replay_session_contract.mjs drives a replay). 關閉回放 closes it, and so does closing the
// pair or leaving the page. Only the day's indexes and its price path are read from the history API. Also the pair's card:
// its whole day's 走勢, coloured from the entry to the exit; and 首頁's 回放, which opens the same replay.
const { runAccountPageTest } = require("./support/account_page.cjs");

runAccountPageTest("account pair replay ui", async ({ base, state, reads, custom, wait, fail, same, text, until, open, show, act, click, rows }) => {
  const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const pair = {
    id: 7, realized_date: "2026-10-15", market: "台股", code: "2330", name: "台積電", trade_type: "當沖", direction: "多",
    qty: 1000, buy_price: 100, sell_price: 102, buy_amount: 100000, sell_amount: 102000, tax: 0, fee: 0, buy_fee: 0, sell_fee: 0,
    profit: 2000, roi: 0.02, buy_ref: "09:05", sell_ref: "09:20", entry: { buy: true, day: "2026-10-15", time: "09:05", price: 100 }, exit: { buy: false, day: "2026-10-15", time: "09:20", price: 102 }, buy_time: "09:05:12", sell_time: "09:20:40",
    buy_trade_id: "TB", sell_trade_id: "TS", entry_minute: 545, hold_period: 15, sort_order: 1,
  };
  const key = "TB|TS";
  const figures = { total_count: 1, total_profit: 2000, return_rate: 0.02, win_rate: 1, win_count: 1, loss_count: 0, avg_win: 2000, avg_loss: null, profit_loss_ratio: null, breakeven_rate: null, cost: 0 };
  custom["/pairs"] = { ok: true, available: true, items: [pair], figures };
  custom["/api/history/day-path"] = { ok: true, prev_close: 99, points: Array.from({ length: 270 }, (_, i) => ({ time: `${String(9 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`, price: 100 + i / 100 })) };
  custom["/api/history/pair-indexes"] = { ok: true, date: "2026-10-15", code: "2330",
    market: { code: "TAIEX", name: "加權", reason: "", points: [{ time: "09:00", price: 20000 }, { time: "09:05", price: 20200 }], prev_close: 20000 },
    industry: { code: "IX0010", name: "半導體類指數", reason: "", points: [{ time: "09:00", price: 1000 }, { time: "09:05", price: 990 }], prev_close: 1000 } };
  await import(`${base}js/dashboard_components.js`);
  await open();
  await show("pairs");

  const row = () => rows()[0];
  same("the 當沖 row shows its clocks only", [row().cells[4], row().cells[6]].map(text), ["09:05", "09:20"]);
  await click(row());
  const story = () => document.querySelector("[data-pair-key] .account-story");
  await until(() => story()?.querySelector("svg"), "the pair's day is drawn");
  // The day in three pieces: before the entry, held in the pair's own colour, after the exit.
  same("the day's line", [...story().querySelectorAll("path.account-chart-line")].map((line) => line.getAttribute("class")), ["account-chart-line", "account-chart-line", "account-chart-line is-held is-up"]);
  const chart = story().querySelector("svg"), area = chart.querySelector(".account-chart-area");
  const perMinute = (Number(chart.getAttribute("viewBox").split(" ")[2]) - 8 - 48) / 269;
  if (Math.abs(Number(area.getAttribute("width")) - 15 * perMinute) > 1) fail(`the coloured span is the 15 minutes held: ${area.getAttribute("width")} of ${15 * perMinute}`);
  if (!text(story()).includes("當天收盤102.69") || !text(story()).includes("漲跌3.69 3.73%")) fail(`the day's close against 昨收: ${text(story())}`);
  await wait(400);   // the pair has finished opening
  await act("replay", key);
  const panel = () => document.querySelector('[data-account-view-panel="pairs"] [data-pair-replay-panel]');
  if (!panel()) fail("the replay opens under the pair's card");
  await wait(80);
  await frames();

  // Two rows of three cards, drawn by the replay itself (no mounted component).
  const cards = [...panel().querySelectorAll(".pair-replay-card")];
  const titles = cards.map((card) => card.querySelector(".pair-replay-title > span").textContent);
  const want = ["走勢資訊", "買賣報價", "成交明細", "技術分析", "價量", "大單流向"];
  if (titles.join("|") !== want.join("|")) fail(`the six cards: ${titles}`);
  // The replay draws its cards itself; only 價量 is 即時報價's own component (使用者 11-03).
  const mounted = [...panel().querySelectorAll("[data-component-id]")].map((node) => node.dataset.componentId);
  if (mounted.join("|") !== "priceFlow") fail(`only 價量 is a mounted component: ${mounted}`);
  const tops = cards.map((card) => Math.round(card.getBoundingClientRect().top));
  const heights = cards.map((card) => Math.round(card.getBoundingClientRect().height));
  if (new Set(tops.slice(0, 3)).size !== 1 || new Set(tops.slice(3)).size !== 1 || tops[3] <= tops[0]) fail(`two rows of three: ${tops}`);
  // The top row lower than the bottom one (使用者 11-03: the play bar in view), each row's cards as tall as each other.
  if (new Set(heights.slice(0, 3)).size !== 1 || new Set(heights.slice(3)).size !== 1 || heights[0] >= heights[3]) fail(`the rows' heights: ${heights}`);
  // 價量 is 即時報價's own component (its ▲/thumb/▼ row scrollbar and 內外盤比 bars), whole and in its own columns,
  // also in a panel as narrow as the 帳務 page leaves it on a 1456px-wide window: the 配對明細 table's own cell rules
  // (a 176px first column, centred, 5px padding) stay on its own cells and never reach the ladder's.
  {
    const { pairReplayContext } = await import(`${base}js/features/account/pair_replay_session.js`);
    const fields = ["large_buy", "large_sell", "large_unknown", "large_count", "small_buy", "small_sell", "small_unknown", "small_count",
      "unclassified_buy", "unclassified_sell", "unclassified_unknown", "unclassified_count"];
    const buckets = [];
    for (let index = 0; index < 30; index += 1) {
      buckets.push({ price: 469 - index * 0.5, volume: 1097, out: 347, in: 750, flow: [0, 172 + index, 0, 6, 347, 578, 0, 418, 0, 0, 0, 0] });
    }
    const card = panel().querySelector("[data-replay-price-flow]");
    if (!card.querySelector(".price-flow [data-role='price-flow-rail']")) fail("價量 is 即時報價's component, with its row scrollbar");
    panel().style.width = "820px";
    pairReplayContext.dataSource.setResolver("priceFlow", () => ({ availability: "AVAILABLE", code: "2330", identity: "replay|test|2330",
      // The header's totals are the replay's B totals (price_volume.totals), not the rows added back up.
      priceVolume: { buckets, flow_fields: fields, totals: { large: { buy: 300, sell: 100 }, small: { buy: 100, sell: 300 }, unclassified: { buy: 0, sell: 0 } } },
      currentPrice: 465, referencePrice: 470 }));
    pairReplayContext.dataSource.invalidate("priceFlow");
    await wait(80);
    await frames();
    const host = card.querySelector("[data-role='price-flow-scroll']");
    const columns = [...host.querySelectorAll("thead th")].map((th) => Math.round(th.getBoundingClientRect().width));
    const firstCell = getComputedStyle(host.querySelector("tbody td"));
    const fits = host.scrollWidth <= host.clientWidth;
    const rail = card.querySelector("[data-role='price-flow-rail']");
    const railShown = rail.getBoundingClientRect().height > 0 && rail.childElementCount > 0;
    panel().style.width = "";
    if (Math.max(...columns) > 80) fail(`價量's columns are its own: ${columns}`);
    if (firstCell.textAlign !== "right") fail(`價量's numbers are right-aligned: ${firstCell.textAlign}`);
    if (!fits) fail(`價量's ladder fits its card: ${host.scrollWidth} > ${host.clientWidth}`);
    if (!railShown) fail("價量's 30 prices scroll with 即時報價's row scrollbar");
    const shares = [...card.querySelectorAll("[data-role='price-flow-summary'] [data-role='outside-ratio']")].map((b) => b.textContent);
    if (shares.join("|") !== "75.00%|25.00%") fail(`價量's 大單／小單 外盤 shares are B's totals: ${shares}`);
  }

  // 走勢資訊 overlays 加權、產業指數 and the stock: the indexes' lines up to the replay time.
  await wait(80);
  await frames();
  const legend = [...panel().querySelectorAll(".pair-replay-legend-item")].map((item) => item.textContent.trim());
  // 股號 漲跌幅, 產業指數 漲跌幅 (加權 is the faint line without a label).
  if (legend.join("|") !== "2330 --|產業指數 1.00%") fail(`the legend: ${legend}`);
  const indexLine = getComputedStyle(panel().querySelector("[data-replay-overlay] polyline.is-market"));
  if (Number(indexLine.strokeOpacity) >= 1) fail(`the indexes are faded behind the stock: ${indexLine.strokeOpacity}`);
  const lines = [...panel().querySelectorAll("[data-replay-overlay] polyline")].map((line) => line.getAttribute("class"));
  if (lines.join("|") !== "pair-replay-line is-market|pair-replay-line is-industry") fail(`the indexes' lines (the stock has no replay here): ${lines}`);
  const colours = lines.map((name) => getComputedStyle(panel().querySelector(`[data-replay-overlay] polyline.${name.split(" ")[1]}`)).stroke);
  if (new Set(colours).size !== 2) fail(`each line its own colour: ${colours}`);
  if (panel().querySelectorAll("[data-replay-overlay] .pair-replay-mark").length !== 2) fail("the entry and exit marks are on 走勢資訊");
  // Without a Market Runtime the stock's cards say the replay is being opened (never a FastAPI read standing in for it).
  if (!/回放/.test(cards[2].textContent)) fail(`成交明細 says why there is no tape: ${cards[2].textContent.trim().slice(0, 80)}`);
  const historyReads = reads.filter((path) => path.startsWith("/api/history/") && !path.includes("/day-path?"));
  if (historyReads.join("|") !== "/api/history/pair-indexes?date=2026-10-15&code=2330") fail(`only the day's indexes are read: ${reads}`);

  // 技術分析's K bar size is the shared expand picker: 5分 first, a click moves the choice.
  const sizes = panel().querySelector("[data-replay-kbar]");
  const pressed = () => [...sizes.querySelectorAll('[data-pick][aria-pressed="true"]')].map((button) => `${button.textContent} ${button.classList.contains("active")}`);
  same("the K bar sizes", [sizes.className, [...sizes.querySelectorAll("[data-pick]")].map((button) => button.dataset.pick), pressed()], ["pill-switch expand-picker", ["1", "5", "15", "30"], ["5分 true"]]);
  sizes.querySelector('[data-pick="15"]').click();
  same("another size", [pressed(), state.actualAccountReplayState.kbarMinutes], [["15分 true"], 15]);

  // The play bar: the day's seconds, from the entry; 播放 and the four speeds.
  const range = document.getElementById("actualPairReplayRange");
  if (range.step !== "1" || Number(range.value) !== 9 * 3600 + 5 * 60) fail(`the bar is the day's seconds, at the entry: ${range.step}/${range.value}`);
  if (document.getElementById("actualPairReplayTime").textContent !== "09:05:00") fail("the time shows the entry");
  const speeds = [...panel().querySelectorAll("[data-replay-speed]")].map((button) => button.textContent).join(" ");
  if (speeds !== "1x 2x 5x 10x") fail(`the speeds: ${speeds}`);
  if (!document.getElementById("actualPairReplayPlay")) fail("播放 is on the bar");
  const barTop = panel().querySelector(".replay-bar").getBoundingClientRect().top;
  if (barTop <= Math.max(...tops)) fail("the play bar is under the cards");

  // Drawn again (a new dashboard, a filter), the page keeps the panel the replay draws in.
  const kept = panel();
  state.accountHooks.redraw();
  if (panel() !== kept || !panel().querySelector(".pair-replay-card")) fail("a redraw of the page keeps the replay's panel");

  // 關閉回放 closes it; so does closing the pair, and leaving the page.
  await act("replay", key);
  if (panel() || state.actualAccountReplayState.pair) fail("關閉回放 closes the replay");
  await act("replay", key);
  if (!panel()) fail("回放 opens it again");
  await click(row());
  await until(() => !panel() && !state.actualAccountReplayState.pair, "closing the pair closes its replay");
  await wait(400);

  // 首頁's own 回放 goes to the pair, opened, with the replay on.
  await show("home");
  await click('[data-account-do="replayPair"]');
  await until(() => state.account.currentView === "pairs", "首頁's 回放 shows 配對明細");
  same("filtered to the pair's day", [state.pageState.pairs.start, state.pageState.pairs.end], [state.pageState.pairs.start, state.pageState.pairs.start]);
});
