// 帳務中心: 實際帳務 and 模擬帳務, one page. This module owns which ledger, market and page are shown, the dashboard they
// belong to, and the drawing: each page (features/account/*_view.js) gives its markup and what its clicks do, and it is
// written over what is there (dom_morph.js), so an update changes the figures and never rebuilds the page.
import { apiGet, apiPost } from "../core/api.js";
import { morphInto } from "../core/dom_morph.js";
import { loadStateHtml } from "../core/load_state_view.js";
import { markPageFrameItems, showPageFrameView } from "../core/page_frame.js";
import { readPreference, writePreference } from "../core/preferences.js";
import { markSegment, syncAllSegmented } from "../core/settings_ui.js";
import { userFacingMessage } from "../core/user_action.js";
import { $ } from "../core/utility.js";
import { subscribeRealtimeSession, subscribeRealtimeView } from "../market_data/realtime.js";
import { accountApiPath, accountStorageKey, isPaperWalletMode, ledgerMarkets, setMessage } from "../features/account/account_format.js";
import { VIEW_TITLES, account, actualAccountScrollController, changeAccountLedger, changeAccountMarket, installAccountPageHooks } from "../features/account/account_state.js";
import { accountSyncDeadlineMs } from "../features/account/account_sync_deadline.js";
import { checksView, marketErrors } from "../features/account/checks_view.js";
import { dailyView } from "../features/account/daily_view.js";
import { releaseUnshownDayPaths } from "../features/account/day_paths.js";
import { daytradeView } from "../features/account/daytrade_page.js";
import { homeView } from "../features/account/home_view.js";
import { followLedgerChanges } from "../features/account/ledger_change_follower.js";
import { forgetShownReads, readTrade } from "../features/account/ledger_reads.js";
import { createPositionMarkTracker } from "../features/account/live_position_marks.js";
import { mobileView } from "../features/account/mobile_cards_view.js";
import { closePairReplay } from "../features/account/pair_replay.js";
import { openWantedReplay, pairsView, showPair } from "../features/account/pairs_view.js";
import { ordersView } from "../features/account/paper_order_history_view.js";
import { stocksView } from "../features/account/stocks_view.js";
import { closeTradeModal, isTradeModalOpen, loadTradeIntoEditor, mountTradeEditor } from "../features/account/trade_editor.js";
import { showTradesOf, tradesView } from "../features/account/trades_view.js";
import { paperHoldings } from "../features/realtime/ledger_holdings.js";

/**
 * A page: `html({width, narrow})` its content; `actionsHtml()` its switches in the title row; `actions` what a click
 * named data-account-do does before the page is drawn again (its answer, a selector, is brought into view); `input`
 * what a typed filter or a slider sets; `bind` its own listeners; `records` its expandable table; `drawn` / `shown` / `left` around its life on screen.
 */
const VIEWS = {
  home: homeView, trades: tradesView, stockStats: stocksView, daily: dailyView, pairs: pairsView, daytrade: daytradeView, orders: ordersView, mobile: mobileView, errors: checksView,
};
/** The pages that show what the holdings are worth now. */
const PRICED_VIEWS = new Set(["home", "mobile"]);
/** Only 台股 has 當沖. */
const TW_VIEWS = new Set(["daytrade"]);
/** A page's side padding, and the window width under which its cards stand under each other (account.css). */
const VIEW_PADDING = 48, VIEW_MAX = 1180, NARROW_WINDOW = 1100;

const pageRoot = () => document.querySelector(".account-page");
const panelOf = (view) => pageRoot()?.querySelector(`[data-account-view-panel="${view}"]`);

/** 委託紀錄 is the paper wallet's only: the actual account has no 模擬下單 orders. */
const viewAvailable = (view) => Object.hasOwn(VIEW_TITLES, view) && (view !== "orders" || isPaperWalletMode());

function loadAccountUiPreference() {
  account.market = readPreference(accountStorageKey("market"), { context: "account market" }) === "美股" && ledgerMarkets().includes("美股") ? "美股" : "台股";
  const view = readPreference(accountStorageKey("view"), { context: "account view" });
  account.currentView = viewAvailable(view) ? view : "home";
}

// ---- drawing

/** The room a page draws its charts for. Only a page with charts asks: measuring lays the page out first. */
function layout() {
  const width = Math.min($("actualAccountContentScroll").clientWidth, VIEW_MAX) - VIEW_PADDING;
  return { width, narrow: window.innerWidth <= NARROW_WINDOW };
}

function drawChrome() {
  const page = pageRoot(), view = account.currentView, paper = isPaperWalletMode();
  page.dataset.accountMode = account.mode;
  $("actualAccountViewTitle").textContent = view === "home" ? (paper ? "模擬帳務" : "實際帳務") : VIEW_TITLES[view];
  const market = page.querySelector(".account-market-switch");
  // The phone's cards cover both markets at once; the paper ledger has one.
  market.hidden = ledgerMarkets().length < 2 || view === "mobile";
  markSegment(market, (button) => button.dataset.market === account.market);
  market.querySelector('[data-market="美股"]').disabled = TW_VIEWS.has(view);
  const mode = page.querySelector(".account-mode-seg");
  mode.classList.toggle("is-paper", paper);
  markSegment(mode, (button) => button.dataset.accountModeTab === account.mode);
  page.querySelectorAll("[data-account-view]").forEach((button) => { button.hidden = !viewAvailable(button.dataset.accountView); });
  page.querySelector('[data-account-view="errors"]').classList.toggle("has-alert", marketErrors().length > 0);
}

/** Draws the page shown from its state. A table's title row stands under the page's filter, whose height it needs. */
function draw() {
  const page = pageRoot(), panel = panelOf(account.currentView);
  if (!account.initialized || !panel) return;
  const view = VIEWS[account.currentView];
  drawChrome();
  if (!account.dashboard) {
    releaseUnshownDayPaths();
    morphInto(panel, loadStateHtml());
    syncAllSegmented(page.querySelectorAll(".account-market-switch, .account-mode-seg"));
    return;
  }
  if (PRICED_VIEWS.has(account.currentView)) followPositionMarks();
  const html = view.html(layout), actions = page.querySelector("[data-account-actions]");
  releaseUnshownDayPaths();
  if (view.records) view.records.render(panel, html);
  else morphInto(panel, html);
  morphInto(actions, view.actionsHtml?.() || "");
  syncAllSegmented(page.querySelectorAll(".account-market-switch, .account-mode-seg, [data-account-actions] .settings-seg, [data-account-view-panel]:not([hidden]) .settings-seg"));
  followSizes(panel.querySelector(".account-filter"));
  view.drawn?.();
  if (account.currentView === "pairs") openWantedReplay();
}

// The charts are drawn for the page's width, and the title rows stand under the filter (which wraps on a narrow window).
let sizes = null;
let drawnWidth = 0;
let watchedFilter = null;

function followSizes(filter) {
  const scroll = $("actualAccountContentScroll");
  if (!sizes) {
    drawnWidth = scroll.clientWidth;
    sizes = new ResizeObserver(() => {
      pageRoot()?.style.setProperty("--account-filter-height", `${watchedFilter?.offsetHeight || 0}px`);
      if (scroll.clientWidth === drawnWidth) return;
      drawnWidth = scroll.clientWidth;
      draw();
    });
    sizes.observe(scroll);
  }
  if (filter === watchedFilter) return;
  if (watchedFilter) sizes.unobserve(watchedFilter);
  watchedFilter = filter;
  // Watching it reports its height once at the start, before the page is painted.
  if (filter) sizes.observe(filter);
  else pageRoot().style.setProperty("--account-filter-height", "0px");
}

// The holdings' current prices come from Market Runtime while a page that shows them is open.
function followPositionMarks() {
  account.positionMarks ??= createPositionMarkTracker({ subscribeView: subscribeRealtimeView, subscribeSession: subscribeRealtimeSession, onChange: draw });
  account.positionMarks.sync((account.dashboard?.positions || []).filter((position) => account.currentView === "mobile" || position.market === account.market));
}

function releasePositionMarks() {
  account.positionMarks?.dispose();
  account.positionMarks = null;
}

function showView(wanted) {
  const view = viewAvailable(wanted) ? wanted : "home";
  if (view !== account.currentView) {
    VIEWS[account.currentView].left?.();
    if (account.currentView === "pairs") closePairReplay();
    if (!PRICED_VIEWS.has(view)) releasePositionMarks();
  }
  if (TW_VIEWS.has(view) && account.market === "美股") {
    changeAccountMarket("台股");
    forgetShownReads();
    writePreference(accountStorageKey("market"), account.market, { context: "account market" });
  }
  account.currentView = view;
  writePreference(accountStorageKey("view"), view, { context: "account view" });
  const page = pageRoot();
  markPageFrameItems(page, (item) => item.dataset.accountView === view);
  showPageFrameView(page, "data-account-view-panel", view);
  VIEWS[view].shown?.();
  draw();
  $("actualAccountContentScroll").scrollTo({ top: 0, behavior: "instant" });
}

function selectMarket(market) {
  if (market === account.market || !ledgerMarkets().includes(market)) return;
  closePairReplay();
  changeAccountMarket(market);
  forgetShownReads();
  writePreference(accountStorageKey("market"), market, { context: "account market" });
  showView(account.currentView);
}

// ---- what a click does

// What every page's rows and links share.
const SHARED_ACTIONS = {
  go: (view) => showView(view),
  toPair: (value) => { showPair(value); showView("pairs"); },
  replayPair: (value) => { showPair(value, { replay: true }); showView("pairs"); },
  toTrades: (query) => { showTradesOf(query); showView("trades"); },
  editTrade: (tradeId) => {
    const trade = readTrade(tradeId);
    if (trade) loadTradeIntoEditor(trade);
  },
};

function onClick(event) {
  const sorted = event.target.closest("th[data-column-sortable='1']");
  if (sorted) { sortBy(sorted); return; }
  const control = event.target.closest("[data-account-do]");
  if (!control || control.disabled) return;
  const { accountDo: name, accountValue: value } = control.dataset;
  if (SHARED_ACTIONS[name]) { SHARED_ACTIONS[name](value); return; }
  const reveal = VIEWS[account.currentView].actions[name](value);
  draw();
  if (reveal) panelOf(account.currentView).querySelector(reveal)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function sortBy(title) {
  const sort = title.closest("[data-account-sort]");
  if (!sort) return;
  VIEWS[account.currentView].actions[sort.dataset.accountSort](title.dataset.columnId);
  draw();
}

function onInput(event) {
  const name = event.target.dataset.accountInput;
  // A Chinese input method's letters are not the text yet.
  if (!name || event.isComposing) return;
  VIEWS[account.currentView].input(name, event.target.value);
  draw();
}

function bindPage() {
  const page = pageRoot(), scroll = $("actualAccountContentScroll");
  page.querySelectorAll("[data-account-view]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.accountView)));
  page.querySelectorAll(".account-market-switch [data-market]").forEach((button) => button.addEventListener("click", () => selectMarket(button.dataset.market)));
  page.querySelectorAll(".account-mode-seg [data-account-mode-tab]").forEach((tab) => tab.addEventListener("click", () => selectLedger(tab.dataset.accountModeTab)));
  for (const area of [scroll, page.querySelector("[data-account-actions]")]) area.addEventListener("click", onClick);
  scroll.addEventListener("input", onInput);
  scroll.addEventListener("compositionend", onInput);
  scroll.addEventListener("keydown", (event) => {
    const title = event.key === "Enter" || event.key === " " ? event.target.closest("th[data-column-sortable='1']") : null;
    if (!title) return;
    event.preventDefault();
    sortBy(title);
  });
  for (const type of ["pointermove", "pointerleave"]) panelOf("home").addEventListener(type, (event) => homeView.hover(type === "pointermove" ? event.target.closest("[data-account-curve]") : null, event.clientX));
  for (const [name, view] of Object.entries(VIEWS)) { view.records?.bind(panelOf(name)); view.bind?.(panelOf(name)); }
  if (account.keyBound) return;
  account.keyBound = true;
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && isTradeModalOpen()) closeTradeModal(); });
}

// ---- the dashboard

// Pure decision: tell a genuine backend read failure (`{ok:false, error}`) apart from a legitimately empty ledger. Only
// an explicit `ok === false` is a failure: callers upstream already throw on a non-JSON or network failure.
export function resolveDashboardLoadOutcome(response) {
  if (response && typeof response === "object" && response.ok === false) {
    const detail = String(response.error || "").trim();
    return { accepted: false, message: detail ? `帳務資料讀取失敗：${detail}` : "帳務資料讀取失敗" };
  }
  return { accepted: true, message: "" };
}

/** Why the dashboard could not be read ("" clears it). The last one read stays on screen, never an empty page. */
function setLoadError(message) {
  const banner = $("actualAccountLoadErrorBanner");
  if (!banner) return;
  banner.textContent = message;
  banner.hidden = !message;
}

async function loadConfig() {
  return isPaperWalletMode() ? { gas_url: "", auto_sync_on_page_open: false, local_only: true } : apiGet("/api/actual-account/config");
}

async function syncAccount() {
  const generation = account.generation;
  setMessage("正在從 Google Sheet 同步…");
  const result = await apiPost("/api/actual-account/sync", { timeoutMs: await accountSyncDeadlineMs(await loadConfig()) });
  if (generation !== account.generation) return;
  if (!result?.ok) throw new Error(result?.error || "同步失敗");
  setMessage(`同步完成：${result.remote_rows ?? result.imported ?? 0} 筆 Raw Transaction`);
  await refreshPage(false);
}

async function refreshPage(allowAutoSync = true) {
  const generation = ++account.generation;
  if (!account.initialized) return;
  const [config, dashboard] = await Promise.all([loadConfig(), apiGet(accountApiPath("/dashboard"))]);
  if (generation !== account.generation) return;
  const outcome = resolveDashboardLoadOutcome(dashboard);
  setLoadError(outcome.message);
  if (outcome.accepted) account.dashboard = dashboard;
  draw();
  // Once per App run: the first time 實際帳務 opens after the App starts. 立即同步 is the way to sync later.
  if (isPaperWalletMode() || !allowAutoSync || account.autoSyncAttempted || !config?.auto_sync_on_page_open || !config?.gas_url) return;
  account.autoSyncAttempted = true;
  // The sync runs beside the page, not as part of showing it: entering 帳務 is a navigation, and navigations run one at
  // a time (navigation_coordinator.js), so awaiting a Google Sheet sync would hold every other page until it ended.
  void syncAccount().catch((error) => {
    console.warn("[ACTUAL ACCOUNT] auto sync failed:", error?.message || error);
    if (generation !== account.generation) return;
    setMessage(userFacingMessage(error, "自動同步失敗，請稍後手動重試", { context: "ACCOUNT_AUTO_SYNC" }), true);
  });
}

installAccountPageHooks({ refreshAfterChange: () => refreshPage(false), redraw: draw, show: showView });

// ---- which ledger

// 帳務 shows one ledger at a time; the choice is remembered.
const ACCOUNT_MODE_KEY = "accountLedgerMode";
const storedLedger = () => (readPreference(ACCOUNT_MODE_KEY, { context: "account ledger" }) === "paper" ? "paper" : "actual");

function useLedger(mode) {
  if (mode !== account.mode) {
    closePairReplay();
    changeAccountLedger(mode);
    forgetShownReads();
  }
  loadAccountUiPreference();
  mountTradeEditor();
  followPaperLedger();
  // A paper trade comes only from 即時報價's 下單: the dock's 新增交易 (the real Google Form) is not offered meanwhile.
  document.body.dataset.dockTradeEntry = isPaperWalletMode() ? "hidden" : "shown";
}

function selectLedger(mode) {
  if (mode === account.mode) return;
  VIEWS[account.currentView].left?.();
  releasePositionMarks();
  writePreference(ACCOUNT_MODE_KEY, mode, { context: "account ledger" });
  useLedger(mode);
  showView(account.currentView);
  void refreshPage().catch((error) => setMessage(userFacingMessage(error, "帳務讀取失敗，請稍後再試", { context: "ACCOUNT_MODE_SWITCH" }), true));
}

// The paper ledger is written by the desk's fills, which this page does not make: while it is shown, the push that tells
// 即時報價's 模擬庫存 reads the dashboard again, and the page shown is drawn from it.
let stopPaperLedgerFollow = null;

function followPaperLedger() {
  if (isPaperWalletMode() === Boolean(stopPaperLedgerFollow)) return;
  if (stopPaperLedgerFollow) { stopPaperLedgerFollow(); stopPaperLedgerFollow = null; return; }
  stopPaperLedgerFollow = followLedgerChanges({
    subscribe: (listener) => paperHoldings.subscribe(listener),
    read: async () => ({ generation: account.generation, dashboard: await apiGet(accountApiPath("/dashboard")) }),
    apply: ({ generation, dashboard }) => {
      // A newer read of the page (a ledger switch) owns what is shown.
      if (generation !== account.generation || !isPaperWalletMode()) return;
      const outcome = resolveDashboardLoadOutcome(dashboard);
      if (!outcome.accepted) throw new Error(outcome.message);
      account.dashboard = dashboard;
      draw();
    },
  });
}

// ---- the page's life

export function initAccountLedgerPage() {
  account.generation += 1;
  account.initialized = true;
  bindPage();
  useLedger(storedLedger());
  showView(account.currentView);
}

/** `onlyMode`: refresh only while that ledger is shown (the trade window writes the actual one). */
export async function refreshAccountLedgerPage(allowAutoSync = true, onlyMode = "") {
  if (onlyMode && onlyMode !== account.mode) return;
  await refreshPage(allowAutoSync);
}

export function disposeAccountPage() {
  account.generation += 1;
  account.initialized = false;
  delete document.body.dataset.dockTradeEntry;
  VIEWS[account.currentView].left?.();
  stopPaperLedgerFollow?.();
  stopPaperLedgerFollow = null;
  releasePositionMarks();
  releaseUnshownDayPaths();
  closePairReplay();
  actualAccountScrollController.cancel();
  sizes?.disconnect();
  sizes = null;
  watchedFilter = null;
}
