// A new market or ledger is one transition in account_state.js: what every page had searched, picked or opened belongs to
// the old one's trades and goes with it, whichever path changes them (the market switch, entering 當沖 from 美股, the
// ledger tabs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.CSS = { escape: String };
globalThis.document = { getElementById: () => null, querySelector: () => null, addEventListener() {} };
const state = await import("../ui/renderer/js/features/account/account_state.js");
// Every page's expandable record table is made here, so a new one is closed with the others.
const table = state.createPageRecords("pairs");
const first = structuredClone(state.pageState);
const choose = () => {
  table.openNow(["a pair"]);
  assert.equal(table.isOpen("a pair"), true);
  Object.assign(state.pageState.trades, { query: "2330", kind: "daytrade", broker: "1000" });
  state.pageState.stockStats.code = "2330";
  state.pageState.daytrade.pick = { from: "entry", label: "09:00~09:10" };
  Object.assign(state.account, { dashboard: { ok: true }, autoSyncAttempted: true });
};
const startedOver = () => { assert.deepEqual(state.pageState, first); assert.equal(table.isOpen("a pair"), false); };

const trades = state.pageState.trades;
choose();
state.changeAccountMarket("美股");
assert.equal(state.account.market, "美股");
startedOver();
assert.equal(state.pageState.trades, trades, "the pages hold their state objects: they are reset, never replaced");
assert.deepEqual(state.account.dashboard, { ok: true }, "a market switch keeps the ledger's dashboard");

choose();
state.changeAccountLedger("paper");
assert.equal(state.account.mode, "paper");
startedOver();
assert.equal(state.account.dashboard, null);
assert.equal(state.account.autoSyncAttempted, true, "the auto-sync is once per App run: a ledger switch does not re-arm it");

const page = readFileSync(new URL("../ui/renderer/js/pages/account.js", import.meta.url), "utf8");
// Once per App run (user 11-05): entering 帳務 again must not re-arm the auto-sync either.
assert.doesNotMatch(page, /autoSyncAttempted\s*=\s*false/, "nothing in the page re-arms the once-per-run auto-sync");
assert.doesNotMatch(page, /accountRecordTables/, "the page closes no record table itself");
// Leaving 帳務 ends what the shown page follows (委託紀錄's paper-orders subscription).
assert.match(page.slice(page.indexOf("export function disposeAccountPage()")), /VIEWS\[account\.currentView\]\.left\?\.\(\);/);
console.log("renderer account state transitions contract passed");
