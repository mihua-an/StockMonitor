// 帳務中心 手機卡片 in a real Chromium (run with Electron): the cards come from the published package, 庫存總覽 from the
// App's own holdings; the group switch is the shared segmented control, and choosing one slides its background: the
// control and the background stay the same elements across the redraw, so the move is a transition.
const { runAccountPageTest } = require("./support/account_page.cjs");

runAccountPageTest("mobile cards ui contract", async ({ custom, wait, fail, same, text, panel, open, show }) => {
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const rank = (name, profit) => ({ data: [{ code: "2330", name, profit, rate: profit / 100000 }] });
  const none = { profit: 0, items: [] };
  custom["/mobile-preview"] = { ok: true, today: "2026-11-05", generated_at: "2026-11-03T14:00:00", last_publish_at: "2026-11-03T13:00:00", entries: {
    summary: { holdingCost: 498200, stockProfit: 9586, daytradingProfit: -3693, dayTarget: 0, weekTarget: 0, monthTarget: 0 },
    "historyTrade:2026/11/03": { date: "2026/11/03", totalSettlement: -398160, dayTrade: none, normalTrade: none, usTrade: none },
    "dayTradeEntryTime:4": { weekdayLabel: "週四" }, "dayTradeEntryTime:5": { weekdayLabel: "週五" },
    "rank:spot:profit": rank("台積電", 9000), "rank:spot:loss": rank("長榮", -4000),
  } };
  await open();
  await show("mobile");
  const cards = () => [...panel().querySelectorAll(".account-phone")];
  same("the phone's 18 cards", cards().length, 18);
  same("the weekdays of the package's day, a Thursday, whatever the clock says", cards().map((card) => text(card.querySelector(".account-head > span"))).filter((title) => title.endsWith("當沖時間分析")), ["週四 當沖時間分析", "週五 當沖時間分析"]);
  const holdings = cards().find((card) => text(card).startsWith("庫存總覽"));
  same("庫存總覽 is the App's holdings; without a price nothing is worth 0", [...holdings.querySelectorAll("tbody tr")].map((row) => [...row.cells].map(text)),
    [["台積電", "1,000", "100.04", "--", "--", "--"], ["長榮", "2,000", "199.08", "--", "--", "--"]]);
  same("the market switch is off: the cards cover both", document.querySelector(".account-market-switch").hidden, true);

  const seg = document.querySelector("[data-account-actions] .settings-seg"), thumb = seg.querySelector(".settings-seg-thumb");
  const [all] = seg.querySelectorAll(".settings-seg-btn"), ranks = [...seg.querySelectorAll(".settings-seg-btn")].find((button) => text(button).startsWith("排名"));
  if (!thumb) fail("the switch has its sliding background");
  await wait(450);
  const left = () => parseFloat(getComputedStyle(thumb).left), before = left();
  if (Math.abs(before - all.offsetLeft) > 1) fail(`the background starts under 全部: ${before} vs ${all.offsetLeft}`);
  ranks.click();
  await frame();
  await frame();
  if (document.querySelector("[data-account-actions] .settings-seg") !== seg || seg.querySelector(".settings-seg-thumb") !== thumb) fail("a choice keeps the switch and its background");
  same("排名's six cards", cards().map((card) => text(card.querySelector(".account-head"))), ["現股賺錢排名", "現股賠錢排名", "當沖賺錢排名", "當沖賠錢排名", "美股賺錢排名", "美股賠錢排名"]);
  if (!text(cards()[0]).includes("台積電") || !text(cards()[1]).includes("長榮")) fail("each card shows its own ranking");
  const moving = left();
  if (!(moving > before && moving < ranks.offsetLeft)) fail(`the background is on its way: ${before} -> ${moving} -> ${ranks.offsetLeft}`);
  await wait(450);
  if (Math.abs(left() - ranks.offsetLeft) > 1) fail(`the background ends under 排名: ${left()} vs ${ranks.offsetLeft}`);
}, { motion: true });
