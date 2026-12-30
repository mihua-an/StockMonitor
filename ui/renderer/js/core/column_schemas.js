// Canonical column definitions.
// Every Renderer data-column Title, including DataGrid consumers, resolves through these schemas.

import { ensureColumnSchema, defineColumnSchema } from "./column_title.js";
import { slotLabel } from "./model_predictions.js";

function withCapabilities(columns, capabilities = {}) {
  return (Array.isArray(columns) ? columns : []).map((column) => ({ ...capabilities, ...column }));
}


export const EVENT_FEED_COLUMNS = defineColumnSchema(withCapabilities([
  { id: "time", title: "時間", width: 78, minWidth: 78, hardMinWidth: 78, flex: 1.1, className: "event-feed-col-time", colClassName: "event-feed-col-time" },
  { id: "code", title: "股號", width: 58, minWidth: 50, flex: 0.8, className: "event-feed-col-code", colClassName: "event-feed-col-code" },
  { id: "name", title: "股名", width: 82, minWidth: 60, flex: 1.0, className: "event-feed-col-name", colClassName: "event-feed-col-name" },
  { id: "info", title: "資訊", minWidth: 82, flex: 3.5, align: "center", className: "event-feed-col-info", colClassName: "event-feed-col-info" },
  // The model's predictions when the event triggered (Rust B writes them into the event: model_predictions[slot]).
  // Shown as 波動, the minutes and a trend icon in the user's 漲跌 colours; the full title is the tooltip.
  { id: "model_3m_up", slot: "3m_up", title: slotLabel("3m_up"), shortTitle: "波動3", icon: "trend-up", width: 64, minWidth: 60, flex: 1, className: "event-feed-col-up", colClassName: "event-feed-col-up" },
  { id: "model_3m_down", slot: "3m_down", title: slotLabel("3m_down"), shortTitle: "波動3", icon: "trend-down", width: 64, minWidth: 60, flex: 1, className: "event-feed-col-down", colClassName: "event-feed-col-down" },
  { id: "model_5m_up", slot: "5m_up", title: slotLabel("5m_up"), shortTitle: "波動5", icon: "trend-up", width: 64, minWidth: 60, flex: 1, className: "event-feed-col-up", colClassName: "event-feed-col-up" },
  { id: "model_5m_down", slot: "5m_down", title: slotLabel("5m_down"), shortTitle: "波動5", icon: "trend-down", width: 64, minWidth: 60, flex: 1, className: "event-feed-col-down", colClassName: "event-feed-col-down" },
], { divider: false, sortable: false, resizable: true }), { id: "eventFeed" });

const tickDetailsColumns = (volume) => defineColumnSchema(withCapabilities([
  // 成交 holds the price box and the 大單 badge's slot (17 px), so a narrow column never lets the badge cover the next
  // column; the others need only their text.
  { id: "time", title: "時間", minWidth: 60, flex: 0.9 },
  { id: "trade", title: "成交", minWidth: 84, flex: 1.3 },
  { id: "change", title: "漲跌", minWidth: 44, flex: 0.8 },
  { id: "change_pct", title: "漲跌幅", minWidth: 48, flex: 0.9 },
  { id: "volume", title: "單量", minWidth: 52, flex: 1, ...volume },
  { id: "total_volume", title: "總量", minWidth: 52, flex: 1 },
], { divider: false, sortable: false, resizable: true }), { id: "tickDetails" });

export const TICK_DETAILS_COLUMNS = tickDetailsColumns();
// Futu's list also shows crypto, whose quantity has 8 decimals (0.00030513): 單量 keeps the width that number needs
// (its text and the cell's padding beside the scrollbar), taken from the other columns when the pane is narrow.
export const FUTU_TICK_DETAILS_COLUMNS = tickDetailsColumns({ minWidth: 80, hardMinWidth: 80 });

// 模擬帳務 (paper_ledger_component.js): fixed shares of the pane's width, so a vertical scrollbar never makes a row
// scroll sideways; an opened row's lines sit under the same columns.
export const PAPER_LEDGER_ORDER_COLUMNS = defineColumnSchema(withCapabilities([
  { id: "name", title: "股名", align: "left", width: "20%" }, { id: "price", title: "價格", width: "18%" },
  { id: "qty", title: "數量", width: "22%" }, { id: "state", title: "狀態／時間", width: "24%" }, { id: "op", title: "", width: "16%" },
], { divider: false, sortable: false, resizable: false }), { id: "paperLedgerOrders" });

export const PAPER_LEDGER_REALIZED_COLUMNS = defineColumnSchema(withCapabilities([
  { id: "name", title: "股名", align: "left", width: "25%" }, { id: "qty", title: "股數", width: "14%" },
  { id: "buy", title: "買價", width: "21%" }, { id: "sell", title: "賣價", width: "21%" }, { id: "profit", title: "損益", width: "19%" },
], { divider: false, sortable: false, resizable: false }), { id: "paperLedgerRealized" });

export const PAPER_LEDGER_POSITION_COLUMNS = defineColumnSchema(withCapabilities([
  { id: "name", title: "股名", align: "left", width: "40%" }, { id: "qty", title: "股數", width: "28%" }, { id: "pnl", title: "總損益", width: "32%" },
], { divider: false, sortable: false, resizable: false }), { id: "paperLedgerPositions" });

// No column declares a minimum: each one's is what its title and the values in its rows need now, measured as they
// are drawn (realtime_quote_table.js, core/column_content_width.js). A fixed minimum sized for the widest value a
// column could ever hold (損益 +123,456.78, 量變 +9999.9%) gave short numbers far more room than they needed
// (使用者 10-20). A list with more columns than its pane scrolls sideways.
export const REALTIME_QUOTE_COLUMNS = defineColumnSchema(withCapabilities([
  // 股名 is as wide as the names need, at most five characters and then "…" (元大台灣50正2), and takes none of a wide
  // pane's room left over (使用者 10-20); a drag makes it wider.
  { id: "name", title: "股名", flex: 0, contentMaxChars: 5 },
  { id: "code", title: "股號", flex: 0.9 },
  { id: "volume_change", title: "量變" },
  { id: "prev_close", title: "昨收" },
  { id: "open", title: "開盤" },
  { id: "current", title: "現價" },
  { id: "best_bid_price", title: "買價" },
  { id: "best_ask_price", title: "賣一" },
  { id: "chg_1m", title: "1m" },
  { id: "chg_3m", title: "3m" },
  { id: "chg_5m", title: "5m" },
  { id: "chg_15m", title: "15m" },
  { id: "chg_30m", title: "30m" },
  { id: "chg_1h", title: "1h" },
  { id: "amplitude", title: "振幅" },
  { id: "day_change_pct", title: "漲幅" },
  { id: "k_1m", title: "1mK" },
  { id: "k_3m", title: "3mK" },
  { id: "k_5m", title: "5mK" },
  { id: "total_volume", title: "成交量" },
  { id: "high", title: "最高" },
  { id: "low", title: "最低" },
  { id: "avg_price", title: "均價" },
], { divider: false, sortable: true, resizable: true }), { id: "realtimeQuote" });

// 即時持倉: the 實際庫存 page's own columns. They are offered only in that page's column list (its own
// profile, quote_presentation.js), never in the ordinary product pages'. The position is the ledger's; the P&L is
// computed on the screen from the row's live price.
export const REALTIME_HOLDING_COLUMNS = defineColumnSchema(withCapabilities([
  { id: "position_qty", title: "股數" },
  { id: "position_pnl", title: "損益" },
  { id: "position_pnl_pct", title: "損益%" },
  { id: "position_avg_cost", title: "成本/股" },
  { id: "position_cost_amount", title: "成本" },
], { divider: false, sortable: true, resizable: true }), { id: "realtimeHolding" });

// The 實際庫存 / 模擬庫存 pages' own layout (使用者 10-20; the other product pages keep theirs): 股號 takes little of
// the room left over, a code never needs more than its six characters.
const HOLDINGS_PAGE_QUOTE_COLUMNS = defineColumnSchema(REALTIME_QUOTE_COLUMNS.map((column) => ({
  ...column,
  ...({ code: { flex: 0.2 } })[column.id],
})), { id: "realtimeQuote" });

export function realtimeQuoteColumnsFor(keys = [], { holdings = false } = {}) {
  const wanted = new Set((Array.isArray(keys) ? keys : []).map(String));
  const quote = holdings ? HOLDINGS_PAGE_QUOTE_COLUMNS : REALTIME_QUOTE_COLUMNS;
  const byId = new Map([...quote, ...REALTIME_HOLDING_COLUMNS].map((column) => [column.id, column]));
  return [...wanted].map((id) => byId.get(id)).filter(Boolean);
}



// Model Center/DataGrid headers are not static HTML. They use
// the same Title engine; DataGrid remains only the scrolling/row shell.
export const TRAINING_TOURNAMENT_COLUMNS = defineColumnSchema([
  ["model","Model"],["status","Status"],["val_log_loss","Val LogLoss"],["val_auc","Val AUC"],["val_brier","Val Brier"],
  ["test_log_loss","Test LogLoss"],["test_auc","Test AUC"],["samples","Train / Val / Test"],["export_diff","ONNX Δ"],
].map(([id,title]) => ({ id, title })), { id: "trainingTournament" });
export const TRAINING_DATASET_HEALTH_COLUMNS = defineColumnSchema([
  ["date","日期"],["rows","Rows"],["shard","Shard"],["status","Status"],["problems","排除的分區"],
].map(([id,title]) => ({ id, title })), { id: "trainingDatasetHealth" });
export const TRAINING_LABEL_SET_COLUMNS = defineColumnSchema([
  ["label","Label"],["samples","Samples"],["valid","Valid"],["missing","Missing"],["distribution","Distribution"],
].map(([id,title]) => ({ id, title })), { id: "trainingLabelSet" });
export const TRAINING_MODEL_REGISTRY_COLUMNS = defineColumnSchema([
  ["target","Target"],["model_id","Champion"],["model","Model"],["val_auc","Val AUC"],["dataset","Dataset"],["feature","Feature Spec"],["status","Status"],["reason","Reason"],
].map(([id,title])=>({id,title})), { id: "trainingModelRegistry" });

// 帳務中心's tables (features/account/): one header each, drawn with their page (renderColumnHeaderHtml). A column of the
// 多單 / 空單 figures wears its side's colour.
const accountTable = (id, columns, capabilities = {}) => defineColumnSchema(
  withCapabilities(columns, { divider: false, sortable: false, resizable: false, ...capabilities }), { id });
const ACCOUNT_STOCK_TITLE = { id: "code", title: "股名", align: "left", className: "account-stock-cell" };
const ACCOUNT_LONG_TITLE = { title: "多單", className: "price-up" }, ACCOUNT_SHORT_TITLE = { title: "空單", className: "price-down" };

const accountTradeColumns = (id, { sortable = false, stock = true } = {}) => accountTable(id, [
  { id: "date", title: "日期", sortable }, { id: "time", title: "時間" }, ...(stock ? [ACCOUNT_STOCK_TITLE] : []),
  { id: "kind", title: "類別" }, { id: "action", title: "買賣" }, { id: "qty", title: "股數" }, { id: "price", title: "成交價" },
  { id: "amount", title: "金額" }, { id: "fee", title: "手續費" }, { id: "tax", title: "交易稅" }, { id: "cash", title: "應收付" },
  { id: "after_qty", title: "交易後庫存" }, { id: "edit", title: "" },
]);
export const ACCOUNT_TRADE_COLUMNS = accountTradeColumns("accountTrades", { sortable: true });
export const ACCOUNT_TRADE_LIST_COLUMNS = accountTradeColumns("accountTradeList");
export const ACCOUNT_STOCK_TRADE_COLUMNS = accountTradeColumns("accountStockTrades", { stock: false });

const accountPairColumns = (id, { sortable = false, stock = true } = {}) => accountTable(id, [
  { id: "date", title: "日期", sortable }, ...(stock ? [{ ...ACCOUNT_STOCK_TITLE, sortable }] : []), { id: "kind", title: "類別" },
  { id: "qty", title: "股數", sortable }, { id: "entry", title: "進場" }, { id: "entry_price", title: "進場價" },
  { id: "exit", title: "出場" }, { id: "exit_price", title: "出場價" }, { id: "hold", title: "持有", sortable },
  { id: "total_profit", title: "損益", sortable }, { id: "roi", title: "報酬率", sortable },
]);
export const ACCOUNT_PAIR_COLUMNS = accountPairColumns("accountPairs", { sortable: true });
export const ACCOUNT_PAIR_LIST_COLUMNS = accountPairColumns("accountPairList");
export const ACCOUNT_STOCK_PAIR_COLUMNS = accountPairColumns("accountStockPairs", { stock: false });

export const ACCOUNT_HOLDINGS_COLUMNS = accountTable("accountHoldings", [
  ACCOUNT_STOCK_TITLE, { id: "qty", title: "股數" }, { id: "avg_cost", title: "平均成本" }, { id: "cost", title: "庫存成本" },
  { id: "mark", title: "現價" }, { id: "unrealized", title: "未實現損益" }, { id: "last_trade", title: "最後一筆交易" },
]);

export const ACCOUNT_DAILY_COLUMNS = accountTable("accountDaily", [
  { id: "date", title: "日期" }, { id: "settlement", title: "交割款" }, { id: "today_realized", title: "已實現" },
  { id: "normal_profit", title: "一般" }, { id: "daytrade_profit", title: "當沖" },
  { id: "long_profit", ...ACCOUNT_LONG_TITLE }, { id: "short_profit", ...ACCOUNT_SHORT_TITLE },
  { id: "daytrade_profit_loss_ratio", title: "當沖盈虧比" }, { id: "normal_trade_diff", title: "一般買賣差" },
  { id: "cumulative_normal_profit", title: "一般累積" }, { id: "cumulative_daytrade_profit", title: "當沖累積" },
], { sortable: true });

// One day's trades and pairs, beside a calendar or under a day's row.
export const ACCOUNT_DAY_TRADE_COLUMNS = accountTable("accountDayTrades", [
  { id: "time", title: "時間" }, ACCOUNT_STOCK_TITLE, { id: "action", title: "買賣" }, { id: "qty", title: "股數" }, { id: "price", title: "成交價" },
]);
export const ACCOUNT_DAY_PAIR_COLUMNS = accountTable("accountDayPairs", [
  ACCOUNT_STOCK_TITLE, { id: "kind", title: "類別" }, { id: "qty", title: "股數" }, { id: "entry_price", title: "進場價" },
  { id: "exit_price", title: "出場價" }, { id: "total_profit", title: "損益" },
]);

/** 當沖分析's 損益分布 by `title` (進場時間, 星期, ...); the two sides' columns only where both sides are shown. */
export function accountBandColumns(title, bothSides) {
  return accountTable("accountBands", [
    { id: "bucket_index", title }, { id: "bar", title: "", sortable: false }, { id: "total_profit", title: "損益" },
    { id: "total_count", title: "筆數" }, { id: "win_rate", title: "勝率" }, { id: "expectancy", title: "平均每筆" },
    { id: "avg_win", title: "平均賺" }, { id: "avg_loss", title: "平均賠" },
    ...(bothSides ? [{ id: "long_profit", ...ACCOUNT_LONG_TITLE }, { id: "short_profit", ...ACCOUNT_SHORT_TITLE }] : []),
  ], { sortable: true });
}

// 當沖's tables: its groups of trades.
export function accountReviewGroupColumns(title, unit, extraTitles) {
  return accountTable("accountReviewGroups", [{ id: "label", title }, { id: "count", title: unit }, { id: "total_profit", title: "損益" },
    ...extraTitles.map((extra, index) => ({ id: `extra${index}`, title: extra }))]);
}
export const ACCOUNT_REVIEW_LOSS_COLUMNS = accountTable("accountReviewLosses", [
  { id: "date", title: "日期" }, { id: "side", title: "多空" }, { id: "entry", title: "進場" }, { id: "exit", title: "出場" }, { id: "hold", title: "抱多久" },
  { id: "profit", title: "損益" }, { id: "roi", title: "報酬率" }, { id: "market", title: "市場" }, { id: "discipline", title: "停損" },
]);
export const ACCOUNT_REVIEW_PLAN_COLUMNS = accountTable("accountReviewPlan", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "多空" }, { id: "by", title: "先碰到哪個條件" },
  { id: "actual", title: "實際" }, { id: "result", title: "調整後" }, { id: "change", title: "差多少" }, { id: "rest", title: "少了這些後" }, { id: "without", title: "" },
]);
export const ACCOUNT_REVIEW_HOLD_COLUMNS = accountTable("accountReviewHold", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "多空" }, { id: "hold", title: "抱多久" }, { id: "exit", title: "出場" },
  { id: "actual", title: "實際" }, { id: "held", title: "抱到那時" }, { id: "best", title: "最多" }, { id: "worst", title: "最少" },
]);
const ACCOUNT_REVIEW_RESULT_TITLES = [
  { id: "count", title: "筆數" }, { id: "wins", title: "最後賺" }, { id: "win_rate", title: "賺錢比例" }, { id: "avg_win", title: "平均賺" }, { id: "avg_loss", title: "平均賠" },
  { id: "ratio", title: "盈虧比" }, { id: "total_profit", title: "損益" },
];
export const ACCOUNT_REVIEW_WAY_COLUMNS = accountTable("accountReviewWays", [{ id: "way", title: "中途" }, { id: "side", title: "多空" }, ...ACCOUNT_REVIEW_RESULT_TITLES]);
export const ACCOUNT_REVIEW_DEPTH_COLUMNS = accountTable("accountReviewDepths", [{ id: "depth", title: "中途最多賠" }, { id: "bar", title: "" }, ...ACCOUNT_REVIEW_RESULT_TITLES]);
export const ACCOUNT_REVIEW_END_COLUMNS = accountTable("accountReviewEnds", [
  { id: "end", title: "中途和最後" }, { id: "count", title: "筆數" }, { id: "share", title: "占賺錢或賠錢的單" }, { id: "average", title: "平均一筆" }, { id: "reached", title: "中途最差或最好" }, { id: "total_profit", title: "損益" },
]);
export const ACCOUNT_REVIEW_AFTER_COLUMNS = accountTable("accountReviewAfter", [
  { id: "at", title: "進場後" }, { id: "long_count", title: "多單" }, { id: "long_move", title: "平均" }, { id: "long_right", title: "走對比例" },
  { id: "short_count", title: "空單" }, { id: "short_move", title: "平均" }, { id: "short_right", title: "走對比例" },
]);
export const ACCOUNT_REVIEW_SQUEEZE_COLUMNS = accountTable("accountReviewSqueeze", [
  { id: "condition", title: "當時看到的" }, { id: "value", title: "情況" }, { id: "count", title: "筆數" }, { id: "days", title: "天數" },
  { id: "hold", title: "抱著" }, { id: "hold_better", title: "比停損好" }, { id: "add", title: "加碼" }, { id: "add_better", title: "比停損好" },
  { id: "turn", title: "反過來" }, { id: "turn_better", title: "比停損好" },
]);
export const ACCOUNT_REVIEW_SQUEEZED_COLUMNS = accountTable("accountReviewSqueezed", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "原本" }, { id: "at", title: "被軋的時候" }, { id: "actual", title: "實際" },
  { id: "stop", title: "停損" }, { id: "hold", title: "抱著" }, { id: "add", title: "加碼" }, { id: "turn", title: "反過來" },
]);
export const ACCOUNT_REVIEW_RULE_COLUMNS = accountTable("accountReviewRules", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "多空" }, { id: "by", title: "沒守哪一條" }, { id: "actual", title: "實際" }, { id: "change", title: "有守會差多少" },
]);
export const ACCOUNT_RULE_DAY_COLUMNS = accountTable("accountRuleDays", [
  { id: "date", title: "日期" }, { id: "count", title: "筆數" }, { id: "kept", title: "有守" }, { id: "broken", title: "沒守" }, { id: "unseen", title: "沒有走勢" }, { id: "total_profit", title: "損益" }, { id: "change", title: "都有守會差多少" },
]);
export const ACCOUNT_COURSE_COLUMNS = accountTable("accountCourse", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "多空" }, { id: "minutes", title: "每一分鐘", align: "left" }, { id: "first", title: "第一次出方向" }, { id: "turned", title: "後來" }, { id: "kind", title: "整個過程" }, { id: "hold", title: "抱多久" }, { id: "profit", title: "損益" },
]);
export const ACCOUNT_BIG_LOSS_COLUMNS = accountTable("accountBigLosses", [
  { id: "date", title: "日期" }, ACCOUNT_STOCK_TITLE, { id: "side", title: "多空" }, { id: "profit", title: "損益" }, { id: "market", title: "大盤" }, { id: "industry", title: "產業" }, { id: "stock", title: "個股" },
  { id: "before", title: "前 15 分個股" }, { id: "first", title: "一進場" }, { id: "added", title: "加碼" }, { id: "stop", title: "停損差多少" },
]);
export const ACCOUNT_REVIEW_PAST_COLUMNS = accountTable("accountReviewPast", [
  { id: "since", title: "從" }, { id: "until", title: "到" }, { id: "rules", title: "規則" }, { id: "count", title: "筆數" }, { id: "broken", title: "沒守" }, { id: "average", title: "平均一筆" },
  { id: "total_profit", title: "損益" }, { id: "again", title: "" },
]);
export function accountReviewConditionColumns(title) {
  return accountTable("accountReviewConditions", [
    { id: "label", title }, { id: "bar", title: "" }, { id: "total_profit", title: "損益" }, { id: "total_count", title: "筆數" }, { id: "day_count", title: "天數" },
    { id: "win_rate", title: "勝率" }, { id: "expectancy", title: "平均每筆" },
  ]);
}

/** 個股數據's figures, a column per kind of trade ({id, title, side}). */
export function accountKindColumns(kinds) {
  const side = { long: ACCOUNT_LONG_TITLE, short: ACCOUNT_SHORT_TITLE };
  return accountTable("accountKinds", [{ id: "label", title: "" }, ...kinds.map(({ id, title }) => ({ id, title, ...side[id] }))]);
}

/** A 手機卡片's table: its titles as the phone shows them; a 股名 column is left-aligned. */
export function accountPhoneColumns(titles) {
  return accountTable("accountPhone", titles.map((title, index) => (title === "股名" ? { ...ACCOUNT_STOCK_TITLE, id: `c${index}` } : { id: `c${index}`, title })));
}

export const PAPER_HISTORY_ORDER_COLUMNS = accountTable("paperHistoryOrders", [
  { id: "date", title: "日期" }, { id: "time", title: "時間" }, ACCOUNT_STOCK_TITLE, { id: "action", title: "買賣" }, { id: "kind", title: "類別" },
  { id: "price", title: "委託價" }, { id: "filled", title: "成交／委託" }, { id: "avg", title: "均價" }, { id: "tif", title: "條件" },
  { id: "state", title: "狀態" }, { id: "reason", title: "原因" },
]);

export const COLUMN_SCHEMA_REGISTRY = Object.freeze(new Map([
  EVENT_FEED_COLUMNS, TICK_DETAILS_COLUMNS,
  REALTIME_QUOTE_COLUMNS, REALTIME_HOLDING_COLUMNS,
  ACCOUNT_TRADE_COLUMNS, ACCOUNT_TRADE_LIST_COLUMNS, ACCOUNT_STOCK_TRADE_COLUMNS, ACCOUNT_PAIR_COLUMNS, ACCOUNT_PAIR_LIST_COLUMNS,
  ACCOUNT_REVIEW_LOSS_COLUMNS, ACCOUNT_REVIEW_PLAN_COLUMNS, ACCOUNT_REVIEW_HOLD_COLUMNS, ACCOUNT_REVIEW_AFTER_COLUMNS, ACCOUNT_REVIEW_SQUEEZE_COLUMNS, ACCOUNT_REVIEW_SQUEEZED_COLUMNS, ACCOUNT_REVIEW_RULE_COLUMNS, ACCOUNT_REVIEW_PAST_COLUMNS,
  ACCOUNT_REVIEW_WAY_COLUMNS, ACCOUNT_REVIEW_DEPTH_COLUMNS, ACCOUNT_REVIEW_END_COLUMNS, ACCOUNT_RULE_DAY_COLUMNS, ACCOUNT_COURSE_COLUMNS, ACCOUNT_BIG_LOSS_COLUMNS,
  ACCOUNT_STOCK_PAIR_COLUMNS, ACCOUNT_HOLDINGS_COLUMNS, ACCOUNT_DAILY_COLUMNS, ACCOUNT_DAY_TRADE_COLUMNS, ACCOUNT_DAY_PAIR_COLUMNS,
  PAPER_LEDGER_ORDER_COLUMNS, PAPER_LEDGER_REALIZED_COLUMNS, PAPER_LEDGER_POSITION_COLUMNS,
  TRAINING_TOURNAMENT_COLUMNS, TRAINING_DATASET_HEALTH_COLUMNS, TRAINING_LABEL_SET_COLUMNS, TRAINING_MODEL_REGISTRY_COLUMNS,
].map((schema) => [schema.schemaId, schema])));

export function resolveColumnSchema(schemaId) { return COLUMN_SCHEMA_REGISTRY.get(String(schemaId || "")) || null; }

export function hydrateCanonicalColumnTitles(root = document) {
  const scope = root?.querySelectorAll ? root : document;
  scope.querySelectorAll("thead[data-column-schema]").forEach((thead) => {
    const schema = resolveColumnSchema(thead.dataset.columnSchema);
    const table = thead.closest("table");
    if (!schema || !table) return;
    // Hydration happens before DataGrid shell creation. Host-specific sort/resize
    // callbacks are mounted later; this pass only guarantees one canonical Title DOM.
    ensureColumnSchema(table, schema, { schemaId: schema.schemaId, interactions: false });
  });
}
