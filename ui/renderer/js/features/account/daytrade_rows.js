// What 當沖's 盤別 and 第幾筆 are drawn with: groups of trades as rows -- a bar of how many, the win rate, the amount -- and
// the trades of the group picked, listed at the end of the page.
import { percentText, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { act, headHtml, linkHtml } from "./page_markup.js";
import { tip } from "./review_charts.js";
import { pairTableHtml } from "./review_trade.js";

const state = pageState.daytrade;

// The groups that can be picked: each one's label and pair ids, collected while the page is written.
let groups = new Map();
export const forgetGroups = () => { groups = new Map(); };
export function pickGroup(key, label, ids) {
  groups.set(key, { label, ids });
  return act("pickGroup", key);
}
export const isGroup = (key) => state.rowGroup === key;

const keyHtml = (up, down) => `<span class="account-key"><i class="is-won"></i>${up}<i class="is-lost"></i>${down}</span>`;
export const WON_LOST = keyHtml("賺", "賠"), LONG_SHORT = keyHtml("多單", "空單");
/** Two counts of `most` as one bar, in the colours of up and down. */
export function countBarHtml(up, down, most) {
  const width = (count) => (most ? (count / most * 100).toFixed(1) : 0);
  return `<span class="account-count-bar"><i class="is-up" style="width:${width(up)}%"></i><i class="is-down" style="width:${width(down)}%"></i></span>`;
}
export const shareText = (share) => (share === null ? "" : `占 ${percentText(share, 0)}`);

/** `count` of `most`, `wins` of them (without it the bar takes the colour of `amount`), their `profit`. `of`: what is counted; `on`: whether it is the one chosen; `action`: a click; `wide`: its label is long. */
export function groupRowHtml({ key, label, count, most, unit = "筆", share = null, wins = null, amount, on = false, action, tips = [], wide = false }) {
  const rate = wins === null || !count ? "" : `勝 ${percentText(wins / count, 0)}`, up = wins ?? (amount > 0 ? count : 0);
  return `<button type="button" class="account-trait is-counted${wide ? " is-wide" : ""}${on ? " is-on" : ""}" aria-pressed="${on}" data-morph-key="${key}" ${count || on ? action : "disabled"} ${tip(...tips)}><span><span>${label}</span></span>
    ${countBarHtml(up, count - up, most)}<span>${count} ${unit}</span><span>${shareText(share)}</span><span>${rate}</span><b>${profit(amount)}</b></button>`;
}

/** The trades of the picked group, or of all of `pairs`: the newest first; `review`: the page's answer, for an opened one. */
export function groupTradesHtml(pairs, title, review, width) {
  const chosen = groups.get(state.rowGroup), ids = chosen && new Set(chosen.ids), shown = ids ? pairs.filter((pair) => ids.has(pair.id)) : pairs;
  return `<div class="account-panel" data-account-picked>${headHtml(`${chosen ? chosen.label : title}　${shown.length} 筆`, chosen ? linkHtml("看全部", "pickGroup") : "")}
    ${pairTableHtml("rows", shown, review, width, "沒有符合的交易")}</div>`;
}
