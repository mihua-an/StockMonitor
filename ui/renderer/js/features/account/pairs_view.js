// 帳務中心 配對明細: every closed trade; an open row tells the trade (pair_story.js) and holds its 回放.
import { ACCOUNT_PAIR_COLUMNS } from "../../core/column_schemas.js";
import { money, percentText, profit, ratioText, returnRate } from "./account_format.js";
import { account, actualAccountReplayState, actualAccountScrollController, createKeptSort, createPageRecords, pageState, sortRows } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { KIND_LABELS, act, cellsHtml, figuresHtml, pairCells, pairKey, panelHtml, pendingHtml, searchHtml, segmentsHtml, setFilterInput, setSpan, showSpan, spanFilterHtml, spanParams, tableHtml } from "./page_markup.js";
import { bindPairReplayControls, closePairReplay, openPairReplay, pairReplayAvailable, replayPanelHtml } from "./pair_replay.js";
import { pairStoryHtml } from "./pair_story.js";

const state = pageState.pairs;
const KINDS = ["all", "normal", "daytrade", "long", "short"].map((kind) => [kind, KIND_LABELS[kind]]);
const RESULTS = [["all", "賺賠"], ["win", "賺"], ["loss", "賠"]];
const FIELDS = { date: "realized_date", code: "code", qty: "qty", hold: "hold_period", total_profit: "profit", roi: "roi" };
const sort = createKeptSort({ key: "actualAccountPairSortKey", direction: "actualAccountPairSortDirection" }, Object.keys(FIELDS), { columnId: "date", direction: "desc" });

const isReplayed = (key) => Boolean(actualAccountReplayState.pair) && pairKey(actualAccountReplayState.pair) === key;

const records = createPageRecords("pairs", { onToggle: (key, opening) => { if (!opening && isReplayed(key)) closePairReplay(); } });

const readPairs = () => ledgerRead("pairs", "/pairs", { market: account.market, query: state.query.trim(), ...spanParams(state), kind: state.kind, result: state.result });

function filterHtml() {
  return `<div class="account-filter" data-morph-key="filter">${searchHtml(state.query)}${spanFilterHtml(state)}${segmentsHtml("kind", KINDS, state.kind)}${segmentsHtml("result", RESULTS, state.result)}</div>`;
}

function detailHtml(pair) {
  const key = pairKey(pair), replayed = isReplayed(key);
  const replay = pairReplayAvailable(pair) ? `<button class="btn secondary" type="button" ${act("replay", key)}>${replayed ? "關閉回放" : "回放"}</button>` : "";
  return `<div class="account-detail"><div class="account-detail-story" data-pair-key="${key}">${pairStoryHtml(pair)}
    <div class="account-story-foot">${figuresHtml([["買進金額", money(pair.buy_amount)], ["賣出金額", money(pair.sell_amount)], ["手續費", money(pair.fee)], ["交易稅", money(pair.tax)]])}${replay}</div></div>
    ${replayed ? replayPanelHtml(actualAccountReplayState.pair) : ""}</div>`;
}

export const pairsView = {
  records,

  html() {
    const read = readPairs();
    if (read.state !== "ready") return filterHtml() + pendingHtml(read);
    showSpan(state, read.data);
    const { items, figures } = read.data, by = sort.get();
    // The ledger's own order is by date; the same day's pairs keep it.
    const shown = by.columnId === "date" ? (by.direction === "desc" ? items : [...items].reverse()) : sortRows(items, by, (pair, columnId) => pair[FIELDS[columnId]]);
    const rows = shown.map((pair) => {
      const key = pairKey(pair);
      return records.rowHtml(key, cellsHtml(pairCells(pair)), { className: "is-clickable" }) + records.detailHtml(key, ACCOUNT_PAIR_COLUMNS.length, () => detailHtml(pair));
    });
    return filterHtml() + panelHtml(figuresHtml([["筆數", figures.total_count.toLocaleString("en-US")], ["損益", profit(figures.total_profit)], ["報酬率", returnRate(figures.return_rate)], ["勝率", percentText(figures.win_rate)],
      ["平均賺", money(figures.avg_win)], ["平均賠", money(figures.avg_loss)], ["盈虧比", ratioText(figures.profit_loss_ratio)], ["手續費＋稅", money(figures.cost)]]))
      + tableHtml(ACCOUNT_PAIR_COLUMNS, rows, { empty: "沒有符合的配對", sticky: true, sort: { name: "sort", ...by } });
  },

  /** After the page is written: the replay's panel gets its controls, and a replay whose row is gone ends. */
  drawn() {
    bindPairReplayControls();
    if (actualAccountReplayState.pair && readPairs().state === "ready" && !document.querySelector("[data-pair-replay-panel]")) closePairReplay();
  },

  actions: {
    span: (value) => setSpan(state, value),
    kind(value) { state.kind = value; },
    result(value) { state.result = value; },
    sort(columnId) { sort.toggle(columnId); },
    replay: (key) => toggleReplay(key),
  },

  input: (name, value) => setFilterInput(state, name, value),
};

function toggleReplay(key) {
  const pair = readPairs().data?.items.find((item) => pairKey(item) === key);
  if (pair && openPairReplay(pair)) actualAccountScrollController.openReplay(`[data-pair-key="${CSS.escape(key)}"]`);
}

// A pair asked for with its 回放 by another page, until its day's pairs are read.
let replayWanted = "";

/** Filters 配對明細 to one pair's day with that pair open; `value`: "date key" (page_markup.js toPairAttrs). */
export function showPair(value, { replay = false } = {}) {
  const at = value.indexOf(" "), date = value.slice(0, at), key = value.slice(at + 1);
  Object.assign(state, { query: "", kind: "all", result: "all", span: "", start: date, end: date });
  records.clear();
  records.openNow([key]);
  replayWanted = replay ? key : "";
}

/** Opens the 回放 a page asked for once the pair is on the page. */
export function openWantedReplay() {
  if (!replayWanted || !document.querySelector(`[data-pair-key="${CSS.escape(replayWanted)}"]`)) return;
  const key = replayWanted;
  replayWanted = "";
  toggleReplay(key);
}

