// The 帳務 page's state: which ledger, market and page are shown, the dashboard read, and what each page has chosen
// (its filters, sort and open row). Every page module reads and writes these objects.
import { createExpandableRecords } from "../../core/components/expandable_records.js";
import { readPreference, writePreference } from "../../core/preferences.js";
import { createAccountScrollController } from "./scroll.js";

export const account = {
  initialized: false,
  generation: 0,
  // Whether this App run has done its one auto-sync on opening 實際帳務 (user 11-05: once per App run).
  autoSyncAttempted: false,
  dashboard: null,
  mode: "actual",
  market: "台股",
  currentView: "home",
  keyBound: false,
  positionMarks: null,
};

/** The pages in their order in the nav; their ids are what `actualAccountView` / `paperWalletView` keep. */
export const VIEW_TITLES = {
  home: "首頁",
  trades: "交易明細",
  stockStats: "個股數據",
  daily: "每日明細",
  pairs: "配對明細",
  daytrade: "當沖",
  orders: "委託紀錄",
  mobile: "手機卡片",
  errors: "資料檢查",
};

/** 當沖's choices: the trades counted on every part of it (`span`, `scope`, `without`), the part shown, then each part's own. `plan`: 調整試算's,
 * the ledger's own until something is changed (review_plan_tab.js openPlan). */
const DAYTRADE = {
  part: "every", span: { span: "all", start: "", end: "" }, scope: "all", without: [], pick: "", stop: 5, askedStop: 5, slip: "0",
  metric: "loss_size", groups: "loss", group: "", allGroups: false,
  like: {}, allLike: false, window: "day", dimension: "settlement",
  sources: false, splits: {}, order: "date", allEvery: false, allStocks: false, minute: 60, askedMinute: 60, within: 60, leftBy: "exit", big: 10,
  held: "all", way: "stop", hold: 13, percent: 100, take: 10, trail: 5, back: 5, allHeld: false, until: 3, reverse: "close", allStopped: false, reason: "", lossStock: "", lossTrade: "",
  after: "wait", allDays: false,
  plan: null, askedPlan: null, planValues: {}, allPlanned: false, adding: false, pair: "",
  since: "", ending: false, allBroken: false, allRuleDays: false,
  spread: "entry", spreadPick: null, list: "loss", rowGroup: "", when: "entry", over: "market", board: {}, allKinds: false,
};

const PAGE_DEFAULTS = {
  home: { period: "all", month: "", day: "", dayTab: "trades" },
  trades: { query: "", start: "", end: "", span: "all", kind: "all", side: "all", broker: "" },
  stockStats: { query: "", kind: "all", code: "", tab: "pairs" },
  daily: { mode: "calendar", month: "", day: "", tab: "trades" },
  pairs: { query: "", start: "", end: "", span: "all", kind: "all", result: "all" },
  daytrade: DAYTRADE,
  orders: { query: "", state: "all", kind: "all" },
  mobile: { group: "" },
  errors: { check: "" },
};

/** What each page has chosen, by page id. */
export const pageState = structuredClone(PAGE_DEFAULTS);

/** The market or the ledger changed: what was searched, opened or picked belongs to the old one's trades. */
function resetPages() {
  for (const [view, defaults] of Object.entries(PAGE_DEFAULTS)) Object.assign(pageState[view], structuredClone(defaults));
  accountRecordTables.forEach((records) => records.clear());
}

export function changeAccountMarket(market) {
  account.market = market;
  resetPages();
}

export function changeAccountLedger(mode) {
  account.mode = mode;
  account.dashboard = null;
  resetPages();
}

// The pages' expandable record tables: a new market or ledger closes what each has open.
const accountRecordTables = new Set();

/** The expandable record table of the page `view`, one row open at a time; `onToggle(key, opening)` as it opens or closes. */
export function createPageRecords(view, { onToggle = null } = {}) {
  const records = createExpandableRecords({
    root: () => document.querySelector(`[data-account-view-panel="${view}"]`),
    redraw: () => accountHooks.redraw(),
    single: true,
    onToggle,
    revealFrom: actualAccountScrollController.revealFrom,
  });
  accountRecordTables.add(records);
  return records;
}

/**
 * A table's sort. `names`: the stored names of its column and its direction, null for one that starts over with each
 * run; a stored column the table does not have reads as the first choice.
 */
export function createKeptSort(names, columns, first) {
  const key = names && readPreference(names.key, { context: "account sort" });
  const direction = names && readPreference(names.direction, { context: "account sort" });
  const sort = columns.includes(key) ? { columnId: key, direction: direction === "asc" ? "asc" : "desc" } : { ...first };
  return {
    get: () => sort,
    /** A title clicked: the other way round when it is the sorted one, else that column, largest first. */
    toggle(columnId) {
      this.set(columnId, sort.columnId === columnId && sort.direction === "desc" ? "asc" : "desc");
    },
    set(columnId, next) {
      Object.assign(sort, { columnId, direction: next });
      if (!names) return;
      writePreference(names.key, columnId, { context: "account sort" });
      writePreference(names.direction, next, { context: "account sort" });
    },
  };
}

/** `rows` by the sorted column, a row without the value last; `valueOf(row, columnId)`. */
export function sortRows(rows, { columnId, direction }, valueOf) {
  const sign = direction === "asc" ? 1 : -1;
  const missing = (value) => value === null || value === undefined || value === "";
  return rows.map((row) => [valueOf(row, columnId), row]).sort(([a], [b]) => {
    if (missing(a) || missing(b)) return Number(missing(a)) - Number(missing(b));
    return (a < b ? -1 : a > b ? 1 : 0) * sign;
  }).map(([, row]) => row);
}

export const actualAccountReplayState = {
  pairId: null,
  pair: null,
  // The replay time ("HH:MM:SS"): the pair's entry when it opens, then Market Runtime's replay position.
  clock: "",
  playing: false,
  requestToken: 0,
  speed: 1,
  // Market Runtime's open of the pair's replay: "idle" | "loading" | "ready" | "error" (refused or failed; loadError
  // says why).
  loadState: "idle",
  loadError: "",
  // The day's 加權 and 產業指數 the 走勢資訊 overlays: {market, industry}, each {name, points, prevClose, note}; null
  // while they are read.
  indexes: null,
  // 技術分析: the K bar size, and the chart minute the mouse points at (null: off the chart).
  kbarMinutes: 5,
  kbarHover: null,
  // 大單流向's charts: "cumulative" (累計) or "minute" (分時).
  flowModes: { large: "cumulative", small: "cumulative" },
};

export const actualAccountScrollController = createAccountScrollController();

// What a page module asks of the page itself. pages/account.js installs it when it loads; until then a call fails
// loudly instead of reporting a saved trade whose account data never refreshes.
const notInstalled = (what) => () => { throw new Error(`account page ${what} is not installed (installAccountPageHooks)`); };
export const accountHooks = {
  /** Reads the ledger again after a trade was added, changed or deleted. */
  refreshAfterChange: async () => notInstalled("refresh")(),
  /** Draws the page shown from its state (only what changed is written). */
  redraw: notInstalled("redraw"),
  /** Shows another page (its state is set first). */
  show: notInstalled("navigation"),
};

/** pages/account.js: how the page refreshes, redraws and changes page. */
export function installAccountPageHooks(hooks) {
  for (const name of ["refreshAfterChange", "redraw", "show"]) {
    if (typeof hooks?.[name] !== "function") throw new TypeError(`installAccountPageHooks needs ${name}`);
  }
  Object.assign(accountHooks, { refreshAfterChange: hooks.refreshAfterChange, redraw: hooks.redraw, show: hooks.show });
}
