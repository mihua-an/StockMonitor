// 當沖's 大賠單: the holdings that lost most, each opening to what the day, the minutes before the entry, what was added and a
// stop say of it; and how often each of these is met among them against among every holding (service/account/daytrade_big.py).
import { ACCOUNT_BIG_LOSS_COLUMNS } from "../../core/column_schemas.js";
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, dayText, percentText, price, profit, returnRate } from "./account_format.js";
import { pageState } from "./account_state.js";
import { ledgerRead } from "./ledger_reads.js";
import { headHtml, pairKindHtml, panelHtml, pendingHtml, segmentsHtml, stockCell } from "./page_markup.js";
import { clockText, tip } from "./review_charts.js";
import { stopTicksHtml } from "./review_leaving.js";
import { FIRST_LABELS, countedParams, isPicked, noteHtml, pick, slipParams, tilesHtml, wordsOf } from "./review_parts.js";
import { tradeTableHtml } from "./review_trade.js";

const state = pageState.daytrade;
const DAY = [["market", "大盤"], ["industry", "產業"], ["stock", "個股"]];

/** One trait: each value's share among the large losses over its share among every holding. */
function traitPanel({ key, label, values }) {
  const share = ({ count, of }) => (of ? count / of : 0), known = values.filter(({ every }) => every.count);
  if (!known.length) return "";
  return panelHtml(`${headHtml(label)}${known.map((value) => {
    const id = `big:${key}:${value.key}`, bar = (tone, group) => `<i class="${tone}" style="width:${Math.round(share(group) * 100)}%"></i>`;
    return `<button type="button" class="account-trait is-shares${isPicked(id)}" data-morph-key="${id}" ${value.big.count ? pick(id, `大賠單，${label}：${value.label}`, value.big.pair_ids) : "disabled"} ${tip(`${label}：${value.label}`, `大賠單 ${value.big.count}/${value.big.of} 次`, `全部 ${value.every.count}/${value.every.of} 次`, `全部合計 ${wordsOf(value.every.profit)}`)}>
      <span>${value.label}</span><span class="account-trait-bars">${bar("is-big", value.big)}${bar("is-every", value.every)}</span><span>${percentText(share(value.big), 0)}</span><span>${percentText(share(value.every), 0)}</span></button>`;
  }).join("")}`);
}

const addedText = (added) => (added.length ? `${added.length} 次${added.some(({ losing }) => losing) ? "，賠錢時" : ""}` : "沒有");

/** What is known of one of them beyond its pair. */
function roundGroups({ closed, shape, before, added, stop, lots, pair_ids: ids }, ticks) {
  return [["收盤", DAY.map(([key, label]) => [label, returnRate(closed[key]), { under: shape[key] }])],
    ["進場前", [["stock", "個股"], ["market", "大盤"]].flatMap(([key, label]) => before.map((moved) => [`${label} ${moved.minutes} 分`, returnRate(moved[key])]))],
    ["整次", [["總共", `${lots} 張`], ...added.map((more) => [`加碼 ${more.lots} 張`, price(more.price), { under: `${clockText(more.minute)} ${more.losing ? "在賠" : "沒賠"}` }]), ["出場", `${ids.length} 筆`], [`守 ${ticks} Tick，差`, stop ? profit(stop.change) : MISSING]]]];
}

export function bigTab(review, { width }) {
  const read = ledgerRead("daytradeBig", "/daytrade-review/big", { ...countedParams(), ...slipParams(), count: state.big, stop: state.askedStop });
  const choose = (counts) => panelHtml(headHtml("賠最多的", segmentsHtml("big", counts.map((count) => [String(count), `${count} 次`]), String(state.big))));
  if (read.state !== "ready") return pendingHtml(read);
  const { rounds, traits, counts, losing, lost, big, holdings, untimed, ticks } = read.data, byId = new Map(review.pairs.map((pair) => [pair.id, pair])), opened = new Map();
  if (!losing) return choose(counts) + panelHtml(emptyStateHtml("沒有賠錢的當沖"));
  const rows = rounds.flatMap((round) => {
    // An opened row is the pair that lost most of the holding, through its day.
    const pairs = round.pair_ids.map((id) => byId.get(id)).filter(Boolean).sort((a, b) => a.profit - b.profit);
    if (!pairs.length) return [];
    const [pair] = pairs, { moved, before, first, added, stop } = round;
    opened.set(pair.id, round);
    return [[pair, [dayText(round.date), stockCell(pair), pairKindHtml(pair), profit(round.profit), ...DAY.map(([key]) => returnRate(moved[key])), returnRate(before.find(({ minutes }) => minutes === 15).stock), first ? FIRST_LABELS[first] : MISSING, addedText(added), stop ? profit(stop.change) : MISSING]]];
  });
  const stopped = rounds.filter(({ stop }) => stop), saved = stopped.reduce((sum, { stop }) => sum + stop.change, 0);
  return `<div class="account-row">${choose(counts)}${stopTicksHtml("試算停損幾 Tick")}</div>
    ${panelHtml(`<div class="account-lead">${profit(big)}</div>${tilesHtml([[`全部賠錢的 ${losing} 次`, profit(lost)], ["占全部賠的錢", percentText(big / lost, 0)], [`都守 ${ticks} Tick 停損，差`, stopped.length ? profit(saved) : MISSING]])}`)}
    ${panelHtml(`${headHtml(`賠最多的 ${rounds.length} 次，點開看那天`)}${tradeTableHtml("big", ACCOUNT_BIG_LOSS_COLUMNS, rows, review, width, { more: (pair) => roundGroups(opened.get(pair.id), ticks) })}`)}
    ${panelHtml(headHtml("大賠單的樣子，和全部的單比", '<span class="account-key"><i class="is-big"></i>大賠單<i class="is-every"></i>全部</span>'))}
    <div class="account-row is-traits">${traits.map(traitPanel).join("")}</div>
    ${noteHtml(`共 ${holdings} 次　／　加碼：算同一次${untimed ? `　／　沒時間：${untimed} 筆不算` : ""}`)}`;
}
