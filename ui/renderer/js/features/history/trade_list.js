// 歷史回放 交易明細: the ledger's 當沖 pairs, read whole and narrowed here by scope, date and what was typed. The replayed
// product's 當沖 markers are the same pairs (history_event_markers.js), so a new read redraws them as well.
import { pickedHistoryDate } from "./picked_date.js";
import { apiGetOk } from "../../core/api.js";
import { userFacingMessage } from "../../core/user_action.js";
import { matchesStock } from "../../core/stock_match.js";
import { historyHooks, historyState } from "./history_state.js";

// The ledger's pairs change when a trade is imported or typed in: an answer this old is read again.
const FRESH_MS = 10000;
let tradeRequestSerial = 0;

/** Reads the pairs unless the ones shown are fresh. The newest read owns the state; an earlier one's answer is dropped. */
export async function loadHistoryTrades({ force = false } = {}) {
  const state = historyState.tradeDetails;
  if (!force && (state.loading || (state.loadedAt && Date.now() - state.loadedAt <= FRESH_MS))) return;
  const request = (tradeRequestSerial += 1);
  state.loading = true;
  historyHooks.invalidateReplayComponents("tradeDetails");
  try {
    const result = await apiGetOk("/api/history/daytrades");
    if (request !== tradeRequestSerial) return;
    Object.assign(state, { rows: Array.isArray(result.items) ? result.items : [], loading: false, loadedAt: Date.now(), error: "" });
  } catch (error) {
    console.warn("[HISTORY] trade list load failed", error);
    if (request !== tradeRequestSerial) return;
    Object.assign(state, { loading: false, error: userFacingMessage(error, "交易明細載入失敗，請稍後再試", { context: "HISTORY_TRADES_LOAD" }) });
  }
  historyHooks.invalidateReplayComponents("tradeDetails");
  historyHooks.rerenderHistoryCurrentChart();
}

/** The rows 交易明細 shows: the typed code (its start) or name narrows 總覽 and 今日 alike. */
export function historyTradeRows() {
  const { rows, scope, query } = historyState.tradeDetails;
  const date = historyTradeDate();
  return rows.filter((row) => (scope !== "today" || String(row.realized_date).slice(0, 10) === date) && matchesStock(row, query));
}

/** 今日's date: the one picked in 交易明細, else the replayed day. */
export function historyTradeDate() {
  return historyState.tradeDetails.date || pickedHistoryDate();
}

/** Every date 今日 can show: the ones with trades and the recorded days, newest first. */
export function historyTradeDates() {
  const dates = new Set([...historyState.dates, ...historyState.tradeDetails.rows.map((row) => String(row.realized_date).slice(0, 10))]);
  return [...dates].filter(Boolean).sort((a, b) => b.localeCompare(a));
}
