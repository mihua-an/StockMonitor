// 當沖's 抱著時怎麼走: the way a trade went between its entry and its exit against how it ended, 多單 and 空單
// apart, and what each way would have made left differently (service/account/daytrade_swings.py). Every row picks its
// trades below; a chosen way of ending is the one drawn at every value.
import { ACCOUNT_REVIEW_DEPTH_COLUMNS, ACCOUNT_REVIEW_END_COLUMNS, ACCOUNT_REVIEW_WAY_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { minutesText, money, percentText, profit, ratioText } from "./account_format.js";
import { pageState } from "./account_state.js";
import { barHtml, barScale, headHtml, linkHtml, panelHtml, rowHtml, tableHtml } from "./page_markup.js";
import { shareOf, sharesBarHtml } from "./review_charts.js";
import { chosenAt, everyValueHtml, inTicks, leavingHtml, planOf, valuesOf } from "./review_leaving.js";
import { half, inner, noteHtml, pick, pickedTraitHtml, relationsHtml, tilesHtml, triedHtml, tryHtml, wordsOf } from "./review_parts.js";

const state = pageState.daytrade;
const ENDS = { clean_win: "一路沒賠過，最後賺", dipped_win: "中途賠過，最後賺", first_ahead_loss: "先賺過，後來才賠", then_ahead_loss: "先賠，中間賺過，最後賠", never_ahead: "一路沒賺過，最後賠" };
const WAYS = { clean: "一路沒賠過", dipped: "中途賠過", ahead: "中途賺過", behind: "一路沒賺過" };

const results = (group) => [group.count, group.wins, percentText(group.win_rate), money(group.avg_win), money(group.avg_loss), ratioText(group.profit_loss_ratio), profit(group.profit)];

function lostPanel({ count, kinds }) {
  const known = kinds.filter((kind) => kind.count && kind.after !== null);
  return panelHtml(`${headHtml(`賠錢的 ${count} 筆，多久開始賠`)}${known.map((kind) => `<div class="account-relation"><span class="account-relation-head"><b>${kind.label}</b>${linkHtml("試算多久出場", "goTo", JSON.stringify({ part: "stops", held: kind.key, way: "under" }))}</span>
    ${tilesHtml([["交易", `${kind.count} 筆`], ["損益", profit(kind.profit)], ["進場多久開始賠", minutesText(Math.round(kind.after))]])}</div>`).join("")}`);
}

const triedTiles = (actual, wins, tried, at) => tilesHtml([["實際", profit(actual)], ["調整後", profit(tried.profit[at])], ["比實際", profit(tried.change[at])], ["有改變", `${tried.count[at]} 筆`], ["實際賺錢", `${wins} 筆`], ["調整後賺錢", `${tried.wins[at]} 筆`]]);

/** One side's trades by how they ended, each beside what the chosen way of leaving makes of it. */
function sidePanel(side, steps, width) {
  if (!side.count) return panelHtml(`${headHtml(side.label)}${emptyStateHtml("沒有交易")}`);
  const { way } = state, values = valuesOf(steps), at = chosenAt(values), plan = planOf(values[at], side.key === "all" ? undefined : [side.key]), idOf = (end) => `end:${side.key}:${end.key}`;
  const open = side.ends.find((end) => state.pick === idOf(end)), drawn = (open || side).tried[way];
  const parts = side.ends.map((end) => ({ count: end.count, profit: end.profit, on: end === open, action: end.count ? pick(idOf(end), `${side.label}：${ENDS[end.key]}`, end.pair_ids) : "disabled", tips: [ENDS[end.key], `${end.count} 筆　${wordsOf(end.profit)}`] }));
  const kinds = side.ends.map((end, index) => (end.count ? `<button type="button" class="account-relation${parts[index].on ? " is-on" : ""}" data-morph-key="${idOf(end)}" ${parts[index].action}><span class="account-relation-head"><b><i class="account-share-mark ${shareOf(end, index).className}" style="${shareOf(end, index).style}"></i>${ENDS[end.key]}</b><b>${end.count} 筆</b></span>
    ${triedTiles(end.profit, end.wins, end.tried[way], at)}</button>` : "")).join("");
  return panelHtml(`${headHtml(`${side.label}　${side.count} 筆`, plan ? tryHtml(plan) : "")}${triedTiles(side.profit, side.wins, side.tried[way], at)}
    ${headHtml(`${open ? ENDS[open.key] : `${side.label}合計`}：每個${inTicks(way) ? " Tick " : "時間"}比實際差多少`)}${everyValueHtml(steps, (index) => drawn.change[index], (index) => [`改變 ${drawn.count[index]} 筆`], { width, height: 170 })}
    ${sharesBarHtml(parts)}<div class="account-kinds">${kinds}</div>`);
}

export function swingPart(data, { width }) {
  const { sides, unseen } = data.swings, shownSides = state.scope === "all" ? sides : sides.filter(({ key }) => key === state.scope), chosen = shownSides[0];
  if (!sides[0].count) return panelHtml(emptyStateHtml("還沒有走勢，先補齊走勢才看得到中途"));
  const row = (key, label, group, cells) => rowHtml(cells, { attrs: group.count ? pick(key, label, group.pair_ids) : "", state: state.pick === key ? "is-on" : "", key });
  // A winner held on: a long and a short run on differently, so they are never added up.
  const { steps } = data.holding.longer, tried = shownSides.filter(({ key }) => key !== "all" || state.way !== "longer"), [every, apart] = [tried.filter(({ key }) => key === "all"), tried.filter(({ key }) => key !== "all")];
  const ways = Object.entries(WAYS).flatMap(([way, label]) => shownSides.map((side) => {
    const group = side.ways.find(({ key }) => key === way);
    return row(`way:${side.key}:${way}`, `${side.label}：${label}`, group, [label, side.label, ...results(group)]);
  }));
  const ends = chosen.ends.filter((end) => end.count).map((end) => row(`end:${chosen.key}:${end.key}`, `${chosen.label}：${ENDS[end.key]}`, end,
    [ENDS[end.key], end.count, percentText(end.share), profit(end.average), profit(end.reached), profit(end.profit)]));
  const scale = barScale(chosen.depths.map((depth) => depth.profit));
  const depths = chosen.depths.map((depth) => row(`depth:${chosen.key}:${depth.key}`, `${chosen.label}：中途最多賠 ${depth.label}`, depth,
    [depth.label, `<td class="account-bar-cell">${barHtml(depth.profit, scale)}</td>`, ...results(depth)]));
  return `${leavingHtml(steps)}
    ${every.map((side) => sidePanel(side, steps, inner(width))).join("")}
    <div class="account-row${apart.length > 1 ? "" : " is-single"}">${apart.map((side) => sidePanel(side, steps, apart.length > 1 ? half(width) : inner(width))).join("")}</div>
    ${triedHtml(data.coverage)}
    ${panelHtml(`${headHtml("中途的樣子，最後有多少會賺")}${tableHtml(ACCOUNT_REVIEW_WAY_COLUMNS, ways)}`)}
    <div class="account-row is-traits">${lostPanel(data.holding.lost)}${pickedTraitHtml(data.traits.find(({ key }) => key === "held"), linkHtml("試算多久出場", "goTo", JSON.stringify({ part: "stops" })))}</div>
    ${panelHtml(`${headHtml(`${chosen.label}：賺錢的單和賠錢的單，中途走到哪裡`)}${tableHtml(ACCOUNT_REVIEW_END_COLUMNS, ends)}`)}
    ${panelHtml(`${headHtml(`${chosen.label}：中途最多賠幾 Tick，最後還會不會賺`, linkHtml("被軋時怎麼做", "goTo", JSON.stringify({ part: "squeeze" })))}${tableHtml(ACCOUNT_REVIEW_DEPTH_COLUMNS, depths)}`)}
    ${relationsHtml(data.relations, ["stop", "hold", "long", "worst"])}
    ${noteHtml(`賠過：超過 1 Tick　／　賺過：已扣費稅${unseen ? `　／　同分鐘進出：${unseen} 筆不算` : ""}`)}`;
}
