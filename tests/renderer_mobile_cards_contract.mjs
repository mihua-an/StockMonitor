// 帳務中心 手機卡片: every phone widget is drawn from the published package, and the day-dependent picks follow
// integrations/gas_web_app/Mobile.gs (historyTrade newest weekday first; entry-time weekdays by today).
import assert from "node:assert/strict";
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window ??= { addEventListener() {}, desktopAPI: {} };
globalThis.document ??= { getElementById: () => null, addEventListener() {}, querySelector: () => null };
const { account } = await import("../ui/renderer/js/features/account/account_state.js");
const { phoneCardGroups, targetWeekdays } = await import("../ui/renderer/js/features/account/mobile_cards_view.js");

const band = (label) => ({ timeRange: label, range: label, totalProfit: 1200, winRate: 0.5, longWinRate: 0.75, shortWinRate: "-", longProfit: 1500, shortProfit: -300 });
const entries = {
  summary: { holdingCost: 250000, stockProfit: 12345.5, daytradingProfit: -800, dayTarget: 0, weekTarget: 800, monthTarget: 0 },
  holdings: { activeHoldings: [{ code: "2330", name: "台積電", shares: 1000, costPerShare: 950, valH: 950000 }] },
  dayTradeWeekSummary: { items: [{ weekday: "一", ...band("") }], dayTradeWinRate: 0.6, dayTradeLongWinRate: 0.7, dayTradeShortWinRate: 0.4 },
  dayTradePriceSummary: { items: [band("0~50")] },
  "historyTrade:2026/10/07": { date: "2026/10/07", totalSettlement: -95000, dayTrade: { profit: 500, items: [{ code: "2317", name: "鴻海", direction: "多", volume: 1000, buyPrice: 200, sellPrice: 201, buyTime: "09:01", sellTime: "10:00", profit: 500 }] },
    normalTrade: { profit: 0, items: [] }, usTrade: { profit: 0, items: [] } },
  "historyTrade:2026/10/06": { date: "2026/10/06", totalSettlement: 0, dayTrade: { profit: 0, items: [] }, normalTrade: { profit: 0, items: [] }, usTrade: { profit: 0, items: [] } },
  "dayTradeEntryTime:3": { weekdayLabel: "週三", summary: { longWinRate: 0.5, shortWinRate: 0.25 }, items: [band("09:00~09:30")] },
  "dayTradeEntryTime:4": { weekdayLabel: "週四", summary: { longWinRate: 1, shortWinRate: "-" }, items: [] },
  "dayTradeEntryTime:week": { weekdayLabel: "整週", summary: {}, items: [] },
  "rank:spot:profit": { data: [{ code: "2330", name: "台積電", profit: 9000, rate: 0.1234 }] },
  "rank:spot:loss": { data: [{ code: "2603", name: "長榮", profit: -4000, rate: -0.05 }] },
  "realizedReport:day": { items: [{ date: "10/07", spotRealized: 0, dayTradeRealized: 500, stockRealized: 500, spotAccumulated: 1, dayTradeAccumulated: 2, recentDayTradeAccumulated: 500 }] },
  "realizedReport:month": { items: [{ date: "26/10", spotRealized: 7, dayTradeRealized: 8, stockRealized: 15, spotAccumulated: 1, dayTradeAccumulated: 2, recentDayTradeAccumulated: 8 }] },
};
account.dashboard = { positions: [{ market: "台股", code: "2330", name: "台積電", qty: 1000, avg_cost: 950, cost_amount: 950000, closing_terms: null }, { market: "台股", code: "2603", name: "長榮", qty: -2000, avg_cost: 200, cost_amount: 400000, closing_terms: null }, { market: "美股", code: "TSM", qty: 1, avg_cost: 1, cost_amount: 1 }] };

// integrations/gas_web_app/Mobile.gs mobileTargetWeekdays_: the weekend and Monday look at Monday and Tuesday, Friday at
// Friday and Monday, any other day at itself and the next.
for (const [day, want] of [["2026-10-05", [1, 2]], ["2026-10-06", [2, 3]], ["2026-10-07", [3, 4]], ["2026-10-08", [4, 5]], ["2026-10-09", [5, 1]], ["2026-10-10", [1, 2]], ["2026-10-11", [1, 2]]]) {
  assert.deepEqual(targetWeekdays(day), want, day);
}

const groups = phoneCardGroups(entries, "2026-10-07");
assert.deepEqual(groups.map(([name, cards]) => [name, cards.length]), [["總覽", 2], ["交易明細", 2], ["當沖分析", 5], ["排名", 6], ["已實現報表", 3]], "the phone's 18 widgets");
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const [[, [summary, holdings]], [, [today, yesterday]], [, [first, second, week, price, weekly]], [, ranks], [, [daily, , monthly]]] = groups;
assert.match(text(summary), /當沖已實現 800/);
assert.match(summary, /<span class="price-down">800<\/span>/, "an amount has no sign: its colour says it, by the one rule");
assert.match(text(holdings), /台積電 1,000 950\.00 -- -- --/, "without a price nothing is worth 0");
assert.match(text(holdings), /長榮 -2,000 200\.00/, "a short's 股數 is its direction");
assert.ok(!text(holdings).includes("TSM"), "庫存總覽 is 台股's");
assert.match(text(today), /今日交易明細 2026\/10\/07 .*鴻海/);
assert.match(text(yesterday), /昨日交易明細 2026\/10\/06 .*沒有交易/);
assert.match(text(first), /^週三 當沖時間分析 多單勝率 50\.0% .*空單勝率 25\.0% .*09:00~09:30 1,200 50\.0% 75\.0% -- 1,500 300/, "Wednesday shows Wednesday first; no rate is '--'");
assert.match(text(second), /^週四 當沖時間分析 多單勝率 100\.0% 空單勝率 --/);
assert.match(text(week), /^整週 當沖時間勝率/);
assert.match(text(price), /0~50/);
assert.match(text(weekly), /當沖週結明細 多單勝率 70\.0% 空單勝率 40\.0%/);
assert.match(text(ranks[0]), /^現股賺錢排名 .*2330 台積電 9,000 .*2330 台積電 12\.34%/, "a rank's rate is a fraction shown in percent");
assert.match(text(ranks[1]), /^現股賠錢排名 .*長榮/);
assert.match(text(daily), /^日實現報表 .*10\/07 0 1 500 2 500 500/);
assert.match(text(monthly), /^月實現報表 .*26\/10 7 1 8 2 15 8/);


// No holding: nothing unrealized is 0, and there is no cost to have a rate of; 模擬帳務's total says the same.
const kept = account.dashboard;
account.dashboard = { positions: [] };
assert.match(text(phoneCardGroups(entries, "2026-10-07")[0][1][1]), /^庫存總覽 未實現 0 報酬率 -- 沒有庫存$/);
account.dashboard = kept;

// What a day opened has one side and the cash that moved, uncoloured; what it closed has both and what it made, a short closed by its buy too.
const item = { code: "2330", name: "台積電", market: "台股", volume: 1000, isSplitPair: false };
const none = { profit: 0, settlement: 0, items: [] };
const [[, [short]]] = phoneCardGroups({ ...entries, "historyTrade:2026/10/08": { date: "2026/10/08", totalSettlement: 0, dayTrade: none, usTrade: none, normalTrade: { ...none, items: [
  { ...item, source: "trade", type: "賣出", buyDate: "", sellDate: "2026/10/08", buyPrice: "", sellPrice: 110, profit: 109626 },
  { ...item, source: "pair", type: "買進", buyDate: "2026/10/08", sellDate: "2026/10/07", buyPrice: 105, sellPrice: 110, profit: 4586 }] } } }, "2026-10-08").slice(1);
const [opened, over] = short.split("<tr").slice(-2);
assert.match(text(`<tr${opened}`), /2330 台積電 10\/08 1,000 110\.00 109,626$/);
assert.ok(!/price-(up|down)">109,626/.test(opened), "the cash of a sale is not a profit");
assert.match(text(`<tr${over}`), /2330 台積電 10\/08 10\/07 1,000 105\.00 110\.00 4,586/);
assert.match(over, /price-up">4,586/);

// 美股: a price as struck, money in cents; a buy's cash has no sign either.
const [[, [, , us]]] = [["", phoneCardGroups({ ...entries, "historyTrade:2026/10/08": { date: "2026/10/08", totalSettlement: 0, dayTrade: none, normalTrade: none, usTrade: { profit: -12.5, settlement: -412.5, items: [
  { ...item, code: "TSM", market: "美股", source: "trade", type: "買進", volume: 1.5, buyDate: "2026/10/08", sellDate: "", buyPrice: 150.1234, sellPrice: "", profit: -225.2 },
  { ...item, code: "TSM", market: "美股", source: "pair", type: "賣出", volume: 2, buyDate: "2026/10/07", sellDate: "2026/10/08", buyPrice: 150.5, sellPrice: 144.25, profit: -12.5 }] } } }, "2026-10-08").flatMap(([, cards]) => cards)]];
assert.match(text(us), /美股 412\.50 .*TSM 10\/08 1\.5 150\.1234 225\.20 TSM 10\/07 10\/08 2 150\.50 144\.25 12\.50$/);

console.log("renderer mobile cards contract passed");
