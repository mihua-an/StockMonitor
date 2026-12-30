// 當沖's 大盤與個股: what the days and moments of the entries were like, the winning ones beside the losing ones. Choosing
// traits leaves only the trades on days like that everywhere on the page, so a day in front of the user can be compared
// (service/account/daytrade_markets.py, daytrade_entries.py).
import { ACCOUNT_REVIEW_AFTER_COLUMNS, accountReviewConditionColumns, accountReviewGroupColumns } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { escapeHtml } from "../../core/utility.js";
import { money, percentText, profit, returnRate, signedMoney } from "./account_format.js";
import { pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { KIND_LABELS, act, barHtml, barScale, headHtml, heatOf, linkHtml, panelHtml, pendingHtml, rowHtml, segmentsHtml, stockHtml, tableHtml } from "./page_markup.js";
import { minuteLinesHtml, tip } from "./review_charts.js";
import { TRAIT_KEY, countedParams, half, isPicked, pick, relationsHtml, tilesHtml, traitHtml, tryHtml, wordsOf } from "./review_parts.js";
import { pairTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const SHOWN = 15;
const DIVISIONS = { settlement: "結算日前後", industry: "產業", stock: "股票", market_entry: "進場時和大盤", stock_entry: "進場時股價位置" };
const WINDOWS = [["day", "當天到進場時"], ["recent", "進場前 15 分鐘"]];
const NAMES = { long: "多單", short: "空單" };
const AFTER_LABELS = { 5: "5 分鐘後", 15: "15 分鐘後", 30: "30 分鐘後", 60: "1 小時後", close: "收盤" };
const moveText = (value) => (value === null ? "" : `${value >= 0 ? "對" : "錯"}方向 ${percentText(Math.abs(value), 2)}`);
/** Traits of the day's order and of the way out have their own pages. */
const ELSEWHERE = new Set(["order", "previous", "held"]);

export const entryActions = {
  like(value) {
    const [key, choice] = value.split("|"), { [key]: before, ...others } = state.like;
    state.like = before === choice ? others : { ...others, [key]: choice };
  },
  likeNone() { state.like = {}; },
  allLike() { state.allLike = !state.allLike; },
  window(value) { Object.assign(state, { window: value, pick: "" }); },
  dimension(value) { Object.assign(state, { dimension: value, pick: "" }); },
};

function pathPanel(title, { won, lost }, width) {
  const lines = [["賺錢", "is-up", won], ["賠錢", "is-down", lost]].filter(([, , path]) => path.count).map(([name, className, path]) => ({ name, className, points: path.points }));
  return panelHtml(`${headHtml(title, `<span class="account-key"><i class="is-up"></i>賺錢 ${won.count}<i class="is-down"></i>賠錢 ${lost.count}</span>`)}${lines.length ? minuteLinesHtml(lines, { width, height: 230 }) : emptyStateHtml("沒有走勢")}`);
}

/** A cell of a grid that picks its trades. */
function heatHtml(cell, most, key, label, text, more = "") {
  if (!cell) return "<i></i>";
  const heat = heatOf(cell.profit, most), classes = [heat.className, isPicked(key).trim()].filter(Boolean).join(" ");
  return `<button type="button"${classes ? ` class="${classes}"` : ""}${heat.style} ${pick(key, label, cell.pair_ids)} ${tip(label, `${cell.count} 筆　賺錢 ${cell.wins} 筆`, wordsOf(cell.profit), more)}>${text}</button>`;
}

function strengthPanel(side, states) {
  const { cells } = side.windows[state.window], most = Math.max(...cells.flat().map((cell) => Math.abs(cell?.profit || 0)));
  const body = cells.map((row, index) => `<span>大盤${states[index]}</span>${row.map((cell, column) => heatHtml(cell, most, `entry-${side.key}-${state.window}-${index}${column}`, `${NAMES[side.key]}，大盤${states[index]}、個股${states[column]}`, cell ? `${cell.count} 筆　${signedMoney(cell.profit)}` : "", cell ? `到收盤 ${moveText(cell.close_move)}` : "")).join("")}`).join("");
  return panelHtml(`${headHtml(`${KIND_LABELS[side.key]}　大盤 × 個股`, `${side.count} 筆，手續費和稅 ${money(side.cost)}`)}<div class="account-heat" style="--account-heat-columns:${states.length}"><span></span>${states.map((label) => `<span>個股${label}</span>`).join("")}${body}</div>`);
}

function timePanel(grid) {
  const most = Math.max(...grid.rows.flatMap((row) => row.cells.map((cell) => Math.abs(cell?.profit || 0))));
  const cells = grid.rows.map((row) => `<span>${row.label}</span>${row.cells.map((cell, index) => heatHtml(cell, most, `grid:${row.label} ${grid.columns[index]}`, `${row.label} ${grid.columns[index]}`, cell ? signedMoney(cell.profit) : "")).join("")}`).join("");
  return panelHtml(`${headHtml("星期 × 進場時間")}<div class="account-heat" style="--account-heat-columns:${grid.columns.length}"><span></span>${grid.columns.map((column) => `<span>${column}</span>`).join("")}${cells}</div>`);
}

function afterPanels(sides, width) {
  const lines = sides.filter((side) => side.path.length).map((side) => ({ name: NAMES[side.key], className: side.key === "long" ? "is-up" : "is-down", points: side.path.map((value, minute) => [minute, value]) }));
  const [long, short] = sides;
  const rows = long.after.map((item, index) => rowHtml([AFTER_LABELS[item.at], ...[item, short.after[index]].flatMap((after) => [`${after.count} 筆`, returnRate(after.move), percentText(after.right, 0)])], { key: `after:${item.at}` }));
  return `<div class="account-row">
    ${panelHtml(`${headHtml("進場後 1 小時，股價平均怎麼走", '<span class="account-key"><i class="is-up"></i>多單<i class="is-down"></i>空單</span>')}${lines.length ? minuteLinesHtml(lines, { width, height: 250, span: [0, 60], ticks: [0, 15, 30, 45, 60], tickText: (minute) => `${minute} 分` }) : emptyStateHtml("進場後不到 1 小時就收盤，畫不出來")}`)}
    ${panelHtml(`${headHtml("進場後，股價往你的方向走了多少")}${tableHtml(ACCOUNT_REVIEW_AFTER_COLUMNS, rows)}`)}
  </div>`;
}

function divisionsPanel(divisions) {
  const bands = divisions[state.dimension], scale = barScale(bands.map((band) => band.total_profit));
  const rows = bands.map((band) => {
    const key = `${state.dimension}:${band.label}`;
    return rowHtml([band.code ? stockHtml(band) : escapeHtml(band.label), `<td class="account-bar-cell">${barHtml(band.total_profit, scale)}</td>`, profit(band.total_profit), band.total_count, band.day_count, percentText(band.win_rate), profit(band.expectancy)],
      { attrs: pick(key, band.code ? `${band.label} ${band.name}` : band.label, band.pair_ids), state: state.pick === key ? "is-on" : "", key });
  });
  return panelHtml(`${headHtml("換一種分法", segmentsHtml("dimension", Object.entries(DIVISIONS), state.dimension))}${tableHtml(accountReviewConditionColumns(DIVISIONS[state.dimension]), rows, { empty: "還沒有走勢，先補齊走勢才能分組" })}`);
}

function modelPanel({ covered, groups }) {
  const rows = groups.map((group) => {
    const key = `model:${group.key}`;
    return rowHtml([group.label, group.count, profit(group.profit), group.wins], { attrs: group.count ? pick(key, group.label, group.pair_ids) : "", state: state.pick === key ? "is-on" : "", key });
  });
  return panelHtml(`${headHtml("進場前模型的看法", `${covered} 筆有紀錄`)}${tableHtml(accountReviewGroupColumns("進場方向", "筆數", ["賺錢筆數"]), rows)}`);
}

export function entryTab(review, { width }) {
  const read = ledgerRead("daytradeMarkets", "/daytrade-review/markets", { ...countedParams(), ...state.like });
  if (read.state !== "ready") return pendingHtml(read);
  const { result, traits, paths, asked, pair_ids: ids, entries, grid, divisions, model } = read.data, room = half(width);
  const names = traits.flatMap(({ key, label, before, values }) => values.filter((value) => value.key === asked[key]).map((value) => ({ key, before, label: `${label}：${value.label}`, value: value.key })));
  const chosen = new Set(ids), like = review.pairs.filter((pair) => chosen.has(pair.id)), shown = state.allLike ? like : like.slice(0, SHOWN);
  const trait = (item) => traitHtml(item, (value) => act("like", `${item.key}|${value.key}`), (value) => state.like[item.key] === value.key);
  const cards = (before) => `<div class="account-row is-traits">${traits.filter((item) => item.before === before && !ELSEWHERE.has(item.key)).map(trait).join("")}</div>`;
  const avoid = names.length && names.every(({ before }) => before) ? tryHtml({ on: ["avoid"], avoid: [names.map(({ key, value }) => `${key}.${value}`).join("+")] }, "試算不做這種盤") : "";
  return `${panelHtml(`${headHtml(names.length ? "像這樣的盤" : "全部的交易", names.length ? `<span class="account-group-links">${avoid}${linkHtml("全部清掉", "likeNone")}</span>` : "")}
      ${names.length ? `<div class="account-plan-parts">${names.map(({ key, label, value }) => `<button type="button" class="account-chip is-on" ${act("like", `${key}|${value}`)}>${label} ✕</button>`).join("")}</div>` : ""}
      <div class="account-lead">${profit(result.profit)}</div>
      ${tilesHtml([["交易", `${result.count} 筆`], ["天數", `${result.days} 天`], ["賺錢", `${result.wins} 筆`], ["賠錢", `${result.count - result.wins} 筆`], ["勝率", percentText(result.win_rate)], ["平均一筆", profit(result.average)], ["賺的時候平均", profit(result.average_win)], ["賠的時候平均", profit(result.average_loss)]])}`)}
    ${panelHtml(headHtml("點今天的樣子，整頁只看類似的盤", TRAIT_KEY))}
    ${cards(true)}
    <div class="account-row">${pathPanel("賺錢和賠錢的日子，大盤平均怎麼走", paths.market, room)}${pathPanel("賺錢和賠錢的日子，個股平均怎麼走", paths.stock, room)}</div>
    ${panelHtml(headHtml("進場那一刻，大盤和個股一起看", segmentsHtml("window", WINDOWS, state.window)))}
    <div class="account-row">${entries.sides.map((side) => strengthPanel(side, entries.states)).join("")}</div>
    ${afterPanels(entries.sides, room)}
    ${grid.columns.length ? timePanel(grid) : ""}
    ${divisionsPanel(divisions)}
    ${panelHtml(headHtml("事後才知道的"))}
    <div class="account-row">${traits.filter((item) => item.key === "day").map(trait).join("")}${modelPanel(model)}</div>
    ${relationsHtml(review.relations, ["size", "against"])}
    ${panelHtml(`${headHtml(`${names.length ? "類似的盤做過的交易" : "全部的交易"}　${like.length} 筆`)}${pairTableHtml("like", shown, review, width, "沒有做過這樣的盤")}${like.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allLike ? "只看前面的" : `全部 ${like.length} 筆`, "allLike")}</div>` : ""}`)}`;
}
