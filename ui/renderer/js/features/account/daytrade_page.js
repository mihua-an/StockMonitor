// 帳務中心 當沖: every trade (每一筆), why it went as it did -- how it was entered (進場), what it did while it was held (抱著), how
// it was left and what another way would have made (停損), when it was made (時間). Every part counts the same trades
// (review_parts.js), and they lead to one another. The ledger service computes all of it (service/account/daytrade_review_service.py); 補齊走勢 asks
// it for the traded days' minutes the user is missing.
import { apiGetOk, apiPost, requireOk } from "../../core/api.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { escapeHtml } from "../../core/utility.js";
import { accountApiPath, setMessage } from "./account_format.js";
import { accountHooks, pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { act, headHtml, linkHtml, panelHtml, pendingHtml, scrolledHtml, segmentsHtml, showSpan } from "./page_markup.js";
import { afterTab, againTab, clockTab, courseActions, directionTab, earnTab, everyTab, flowTab, settledTab, stocksTab, stoodTab, usualTab } from "./course_tabs.js";
import { boardActions, boardsTab } from "./daytrade_boards_tab.js";
import { orderTab } from "./daytrade_order_tab.js";
import { forgetGroups } from "./daytrade_rows.js";
import { spreadActions, spreadTab } from "./daytrade_spread_tab.js";
import { bigTab } from "./review_big_tab.js";
import { entryActions, entryTab } from "./review_entry_tab.js";
import { leavePart } from "./review_leave_tab.js";
import { leavingActions } from "./review_leaving.js";
import { lossPart } from "./review_loss_tab.js";
import { overviewTab } from "./review_overview_tab.js";
import { countedActions, countedDay, countedHtml, countedParams, forgetPicks, picked, slipParams, withoutHtml } from "./review_parts.js";
import { openPlan, planActions, planTab, slidePlan } from "./review_plan_tab.js";
import { rhythmTab } from "./review_rhythm_tab.js";
import { rulesActions, rulesTab } from "./review_rules_tab.js";
import { squeezePart } from "./review_squeeze_tab.js";
import { swingPart } from "./review_swing_tab.js";
import { bindReviewTooltip } from "./review_tooltip.js";
import { pairTableHtml, reviewRecords, tradeActions } from "./review_trade.js";

const state = pageState.daytrade;
/** The five groups with their parts: each [its key, its name, what draws it]. */
const GROUPS = [
  ["every", "每一筆", [["every", "每一筆", everyTab], ["overview", "總覽", overviewTab]]],
  ["entry", "進場", [["direction", "出方向", directionTab], ["boards", "盤別", boardsTab], ["entry", "大盤與個股", entryTab], ["stocks", "個股", stocksTab]]],
  ["hold", "抱著", [["earn", "多久賺錢", earnTab], ["flow", "賺賠過程", flowTab], ["usual", "進場後走勢", usualTab], ["clock", "盤中走勢", clockTab], ["stood", "當時賺賠", stoodTab], ["again", "賺回來", againTab], ["settled", "一路賺賠", settledTab], ["path", "中途賺賠", swingPart]]],
  ["exit", "停損", [["stops", "停損試算", leavePart], ["after", "後續走勢", afterTab], ["squeeze", "被軋時", squeezePart], ["loss", "賠錢的單", lossPart], ["big", "大賠單", bigTab], ["plan", "調整試算", planTab], ["rules", "我的規則", rulesTab]]],
  ["time", "時間", [["spread", "損益分布", spreadTab], ["order", "第幾筆", orderTab], ["rhythm", "一天的節奏", rhythmTab]]],
];
const groupOf = (part) => GROUPS.find(([, , parts]) => parts.some(([key]) => key === part));
const DRAW = Object.fromEntries(GROUPS.flatMap(([, , parts]) => parts.map(([key, , draw]) => [key, draw])));
// The parts with fills that were tried, or with whether a stop was kept to: 滑價 counts there.
const TRYING = new Set(["overview", "path", "stops", "after", "squeeze", "loss", "big", "plan", "rhythm"]);
const FILL_POLL_MS = 1500;
// The sliders move over what is in the answer already; what depends on the stop elsewhere is asked for once it rests.
const STOP_REST_MS = 400;
let stopTimer = 0;

// ---- 補齊走勢: the run the service reports; `filled` asks the review again when one ends.
let fill = { state: "IDLE", done: 0, total: 0, error: "" };
let filled = 0;
let watching = false;

async function watchFill(path, answer) {
  if (watching) return;
  watching = true;
  try {
    fill = requireOk(answer, "補齊走勢");
    while (fill.state === "RUNNING") {
      accountHooks.redraw();
      await new Promise((resolve) => { setTimeout(resolve, FILL_POLL_MS); });
      fill = await apiGetOk(path);
    }
    filled += 1;
  } catch (error) {
    fill = { state: "FAILED", done: 0, total: 0, error: "補齊走勢失敗，請再試一次" };
    console.error("[daytrade review] filling the traded days failed:", error);
  } finally {
    watching = false;
  }
  accountHooks.redraw();
}

/** Only while there are trades whose minutes are missing: what looks at how a trade went leaves them out. */
function coveragePanel({ pairs, covered, missing_days: missing }) {
  const running = fill.state === "RUNNING";
  if (!missing && !running && !fill.error) return "";
  const button = running ? `補齊中 ${fill.done} / ${fill.total}` : `<button class="settings-row-btn" type="button" ${act("fill")}>補齊走勢</button>`;
  return panelHtml(`${headHtml(`${pairs - covered} 筆交易還沒有走勢，停損和抱著時的數字不含這些`, button)}${fill.error ? `<div class="account-warn">${escapeHtml(fill.error)}</div>` : ""}`);
}

// ---- the page

function picksPanel(data, { width }) {
  const chosen = picked();
  if (!chosen) return "";
  // A day's trades are of both sides, whichever is counted.
  const ids = new Set(chosen.ids), shown = [...data.pairs, ...data.others].filter((pair) => ids.has(pair.id));
  return `<div class="account-panel" data-account-picked>${headHtml(`${escapeHtml(chosen.label)}　${shown.length} 筆`, linkHtml("關閉", "pick"))}
    ${pairTableHtml("picked", shown, data, width, "沒有符合的交易")}</div>`;
}

/** Shows a part with the `choices` made for it: what was picked and opened on the one before is let go. */
function showPart(part, choices = {}) {
  Object.assign(state, { pick: "", rowGroup: "", spreadPick: null, ending: false, ...choices, part });
  reviewRecords.clear();
}

function chooseStop(value) {
  state.stop = Number(value);
  if (state.pick.startsWith("cut-")) state.pick = "";
  clearTimeout(stopTimer);
  stopTimer = setTimeout(() => { state.askedStop = state.stop; accountHooks.redraw(); }, STOP_REST_MS);
}

export const daytradeView = {
  records: reviewRecords,

  actionsHtml: () => segmentsHtml("partGroup", GROUPS.map(([key, title]) => [key, title]), groupOf(state.part)[0]),

  html(layout) {
    const parts = scrolledHtml(segmentsHtml("part", groupOf(state.part)[2].map(([key, title]) => [key, title]), state.part)), read = ledgerRead("daytradeReview", "/daytrade-review", { ...countedParams(), ...slipParams(), stop: state.askedStop }, filled);
    if (read.state !== "ready") return parts + pendingHtml(read);
    showSpan(state.span, read.data);
    openPlan(read.data.plan);
    const { data } = read, room = layout(), choice = parts + (state.part === "rules" ? "" : countedHtml(TRYING.has(state.part)) + withoutHtml(data.without));
    forgetPicks();
    forgetGroups();
    if (!data.pairs.length && state.part !== "rules") return choice + emptyStateHtml("沒有這樣的當沖");
    return choice + DRAW[state.part](data, room) + picksPanel(data, room) + coveragePanel(data.coverage);
  },

  bind: bindReviewTooltip,

  input(name, value) {
    if (name === "hold" || name === "percent") leavingActions[name](value);
    else if (name === "minute") courseActions.minute(value);
    else if (name === "start" || name === "end") countedDay(name, value);
    else if (name === "since") state.since = value;
    else slidePlan(name.slice("plan-".length), value);
  },

  /** A run started before the page was opened again is still followed. */
  shown() {
    const path = accountApiPath("/daytrade-review/paths");
    apiGetOk(path).then((answer) => { if (answer.state === "RUNNING") watchFill(path, answer); },
      (error) => setMessage(`讀取補齊走勢的進度失敗：${error?.message || error}`, true));
  },

  actions: {
    ...countedActions,
    ...courseActions,
    ...boardActions,
    ...spreadActions,
    ...entryActions,
    ...leavingActions,
    ...planActions,
    ...rulesActions,
    ...tradeActions,
    partGroup(value) { showPart(GROUPS.find(([key]) => key === value)[2][0][0]); },
    part(value) { showPart(value); },
    /** To another part with its choices made: what a finding links to. */
    goTo(target) { const { part, ...choices } = JSON.parse(target); showPart(part, choices); },
    big(value) { Object.assign(state, { big: Number(value), pick: "" }); },
    pickGroup(value) {
      state.rowGroup = !value || state.rowGroup === value ? "" : value;
      return state.rowGroup ? "[data-account-picked]" : null;
    },
    metric(value) { state.metric = value; },
    groups(value) { Object.assign(state, { groups: value, pick: "" }); },
    /** A row of 總覽: looked at closer, its trades lit and listed; once more, every trade again. */
    group(value) { Object.assign(state, { group: value, pick: state.pick === value ? "" : value }); },
    allGroups() { state.allGroups = !state.allGroups; },
    stop(value) { chooseStop(value); },
    held(value) { Object.assign(state, { held: value, pick: "" }); },
    allHeld() { state.allHeld = !state.allHeld; },
    until(value) { Object.assign(state, { until: Number(value), pick: "" }); },
    reverse(value) { state.reverse = value; },
    allStopped() { state.allStopped = !state.allStopped; },
    reason(value) { Object.assign(state, { reason: state.reason === value ? "" : value, lossStock: "", lossTrade: "" }); },
    lossStock(value) { Object.assign(state, { lossStock: value, lossTrade: "" }); },
    lossTrade(value) { state.lossTrade = value; },
    after(value) { state.after = value; },
    allDays() { state.allDays = !state.allDays; },
    pick(value) { state.pick = state.pick === value ? "" : value; },
    fill() {
      const path = accountApiPath("/daytrade-review/paths");
      fill = { state: "RUNNING", done: 0, total: 0, error: "" };
      apiPost(path).then((answer) => watchFill(path, answer), (error) => watchFill(path, { ok: false, error: String(error?.message || error) }));
    },
  },
};
