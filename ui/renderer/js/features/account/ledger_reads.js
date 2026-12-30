// 帳務中心's reads of the ledger: every page asks its own question (`<ledger>/overview`, `/trades?query=…`, …) when it
// is drawn, and is drawn again when the answer arrives.
//
// Answers are kept per dashboard: a new dashboard (the ledger changed, the page reloaded) starts empty, so what is
// shown always becomes the ledger the dashboard describes. While a page's question is being answered -- the next
// letter of a search, a new dashboard -- it keeps the last answer it showed (`slot`), so the page never blinks to
// 載入中. A read that failed stays failed for that dashboard (shown, recorded), not retried on every draw.
import { apiGet } from "../../core/api.js";
import { accountApiPath } from "./account_format.js";
import { account, accountHooks } from "./account_state.js";

const readsByDashboard = new WeakMap();
const shown = new Map();

function readsOfDashboard() {
  const dashboard = account.dashboard;
  if (!dashboard) return null;
  let reads = readsByDashboard.get(dashboard);
  if (!reads) {
    reads = new Map();
    readsByDashboard.set(dashboard, reads);
  }
  return reads;
}

function start(reads, key, path) {
  const entry = { state: "loading", data: null, error: "" };
  reads.set(key, entry);
  const fail = (message) => {
    entry.state = "failed";
    entry.error = message;
    console.error(`[account read] ${path} failed: ${message}`);
  };
  apiGet(path)
    .then((answer) => {
      if (answer?.ok === true && answer.available === false) {
        entry.state = "unavailable";
        entry.error = String(answer.ledger_state?.reason || "帳務需要重新計算");
      } else if (answer?.ok === true) {
        entry.state = "ready";
        entry.data = answer;
      } else fail(String(answer?.error || answer?.message || "讀取失敗"));
    }, (error) => fail(String(error?.message || error)))
    .then(() => { if (readsOfDashboard() === reads) accountHooks.redraw(); });
  return entry;
}

/**
 * The answer to `path` with `params` (empty ones are left out) on the ledger shown: { state: "loading" | "ready" |
 * "unavailable" | "failed", data, error }. `slot` names the place it is shown in. `version` asks again when it changes
 * though the question is the same (the paper orders' revision).
 */
export function ledgerRead(slot, path, params = {}, version = "") {
  const reads = readsOfDashboard();
  if (!reads) return shown.get(slot) || { state: "loading" };
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== "" && value !== null && value !== undefined));
  const url = accountApiPath(`${path}${query.size ? `?${query}` : ""}`);
  const key = `${url}#${version}`;
  const entry = reads.get(key) || start(reads, key, url);
  if (entry.state !== "loading") shown.set(slot, entry);
  return entry.state === "loading" ? shown.get(slot) || entry : entry;
}

/** The ledger or the market changed: nothing of the old one is shown while the new one is read. */
export function forgetShownReads() {
  shown.clear();
}

function readyAnswers() {
  return [...(readsOfDashboard()?.values() || [])].filter((entry) => entry.state === "ready").map((entry) => entry.data);
}

const tradesOf = (data) => [data.trades, data.items, ...(data.checks || []).map((check) => check.trades)]
  .flatMap((rows) => (Array.isArray(rows) ? rows : [])).filter((row) => row.trade_id);

/** A trade the page already read (a row's 編輯 names it by id), or null. */
export function readTrade(tradeId) {
  for (const data of readyAnswers()) {
    const trade = tradesOf(data).find((row) => String(row.trade_id) === String(tradeId));
    if (trade) return trade;
  }
  return null;
}

/** The name of a stock the page already read, "" when none names it. */
export function readStockName(code) {
  const wanted = String(code || "").trim().toUpperCase();
  if (!wanted) return "";
  for (const data of readyAnswers()) {
    const row = [data.items, data.trades, data.stocks].flatMap((rows) => (Array.isArray(rows) ? rows : []))
      .find((item) => item.name && String(item.code || "").toUpperCase() === wanted);
    if (row) return String(row.name);
  }
  return "";
}
