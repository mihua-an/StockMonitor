// One closed trade told as a card: which stock, how much it made, and -- a 台股 當沖 -- its whole day's 走勢 with the held
// time coloured; without a day's path, its entry and exit on a line each.
import { signedValueClass } from "../../core/market_color_policy.js";
import { escapeHtml } from "../../core/utility.js";
import { MISSING, dayText, percentText, price, profit, qtyText, returnRate } from "./account_format.js";
import { dayPath } from "./day_paths.js";
import { act, dim, figuresHtml, holdText, isDaytrade, pairEnds, pairKey, pairKindHtml, stockHtml } from "./page_markup.js";
import { pairReplayAvailable } from "./pair_replay.js";
import { REPLAY_MINUTES, replayMinuteOf } from "./pair_replay_model.js";

const CHART_HEIGHT = 190;
const LABEL_GAP = 14;
/** The room at the right of a day drawn with its stop: the stop's price stands there, beside its line. */
export const STOP_ROOM = 76;

/** The day's 走勢 of `pair`: grey where it was not held, its own colour from the entry to the exit. `stop`: {price, minute,
 * label}, a level across the day and the time it was touched (null: never). */
export function dayChartHtml(pair, path, width, stop = null) {
  const left = 58, right = width - (stop ? STOP_ROOM : 14), top = 24, bottom = CHART_HEIGHT - 40, reference = path.prevClose;
  const points = path.points.map((point) => [replayMinuteOf(point.time), point.price]).filter(([minute, value]) => minute !== null && minute >= 0 && minute < REPLAY_MINUTES && value > 0);
  const [entry, exit] = pairEnds(pair);
  const from = replayMinuteOf(entry.time), to = replayMinuteOf(exit.time);
  const values = [...points.map(([, value]) => value), entry.price, exit.price, ...(reference ? [reference] : []), ...(stop ? [stop.price] : [])];
  const high = Math.max(...values), low = Math.min(...values);
  const x = (minute) => left + minute / (REPLAY_MINUTES - 1) * (right - left), y = (value) => top + (high - value) / (high - low || 1) * (bottom - top);
  const line = (list) => list.map(([minute, value], index) => `${index ? "L" : "M"}${x(minute).toFixed(1)} ${y(value).toFixed(1)}`).join("");
  const start = [from, entry.price], end = [to, exit.price], tone = pair.profit >= 0 ? "is-up" : "is-down";
  // The highest and the lowest are always named, 昨收 only where its text touches neither.
  const labels = [...new Set([high, low, ...(reference && Math.min(y(reference) - y(high), y(low) - y(reference)) >= LABEL_GAP ? [reference] : [])])];
  const mark = (point, minute, above) => {
    const at = x(minute), anchor = at < left + 70 ? "start" : at > right - 70 ? "end" : "middle";
    return `<line class="account-chart-deal ${tone}" x1="${at.toFixed(1)}" x2="${at.toFixed(1)}" y1="${top}" y2="${bottom}"/>`
      + `<text class="account-chart-tag" x="${at.toFixed(1)}" y="${above ? 12 : bottom + 17}" text-anchor="${anchor}">${point.buy ? "買進" : "賣出"} ${point.time}　${price(point.price)}</text>`;
  };
  const hours = [0, 60, 120, 180, 240].map((minute) => `<text x="${x(minute).toFixed(1)}" y="${CHART_HEIGHT - 4}" text-anchor="${minute ? "middle" : "start"}">${String(9 + minute / 60).padStart(2, "0")}:00</text>`).join("");
  return `<svg class="account-chart" height="${CHART_HEIGHT}" viewBox="0 0 ${width} ${CHART_HEIGHT}">
    <rect class="account-chart-area ${tone}" x="${x(from).toFixed(1)}" y="${top}" width="${Math.max(2, x(to) - x(from)).toFixed(1)}" height="${bottom - top}"/>
    ${reference ? `<line class="account-chart-zero" x1="${left}" x2="${right}" y1="${y(reference).toFixed(1)}" y2="${y(reference).toFixed(1)}"/>` : ""}
    ${labels.map((value) => `<text x="${left - 8}" y="${(y(value) + 4).toFixed(1)}" text-anchor="end">${price(value)}</text>`).join("")}${hours}
    <path class="account-chart-line" d="${line([...points.filter(([minute]) => minute < from), start])}"/><path class="account-chart-line" d="${line([end, ...points.filter(([minute]) => minute > to)])}"/>
    <path class="account-chart-line is-held ${tone}" d="${line([start, ...points.filter(([minute]) => minute > from && minute < to), end])}"/>
    ${stop ? `<line class="account-chart-level" x1="${left}" x2="${right}" y1="${y(stop.price).toFixed(1)}" y2="${y(stop.price).toFixed(1)}"/><text class="account-chart-tag" x="${right + 6}" y="${(y(stop.price) + 4).toFixed(1)}">${stop.label}</text>` : ""}
    ${stop?.minute ? `<line class="account-chart-touch" x1="${x(replayMinuteOf(stop.minute)).toFixed(1)}" x2="${x(replayMinuteOf(stop.minute)).toFixed(1)}" y1="${(y(stop.price) - 8).toFixed(1)}" y2="${(y(stop.price) + 8).toFixed(1)}"/>` : ""}
    ${mark(entry, from, entry.price >= exit.price)}${mark(exit, to, exit.price > entry.price)}</svg>`;
}

function dealHtml(pair, end) {
  return `<div class="account-story-deal"><span class="${end.buy ? "price-up" : "price-down"}">${end.buy ? "買進" : "賣出"}</span><span>${`${dayText(end.day)} ${end.time}`.trim()}</span>`
    + `<b>${price(end.price)}</b><span>${qtyText(pair.qty)} 股</span></div>`;
}

/** The day's close, or while it runs the price of its newest minute, against 昨收. */
function lastPriceHtml(path) {
  const last = path.points.at(-1).price, change = path.prevClose ? last - path.prevClose : null, tone = signedValueClass(change);
  return figuresHtml([[path.closed ? "當天收盤" : "現價", `<span class="${tone}">${price(last)}</span>`],
    ["漲跌", change === null ? MISSING : `<span class="${tone}">${price(Math.abs(change))}　${percentText(change / path.prevClose, 2)}</span>`]]);
}

/** The card of `pair`, `width` pixels of chart; `title` (最賺一筆) stands before how long it was held. */
export function pairStoryHtml(pair, { title = "", width = 520 } = {}) {
  const replayable = pairReplayAvailable(pair);
  const path = replayable ? dayPath(pair.realized_date, pair.code) : null;
  const drawn = Boolean(path?.points.length), hold = holdText(pair);
  const when = `${title ? `${title}　` : ""}${drawn ? `${dayText(pair.realized_date)}　` : ""}${hold === "當天" ? "當天買賣" : `持有 ${hold}`}`;
  // A card's own 回放 goes to the pair; in 配對明細 the replay's button stands under the card.
  const replay = title && replayable ? `<button class="btn secondary" type="button" ${act("replayPair", `${pair.realized_date} ${pairKey(pair)}`)}>回放</button>` : "";
  const note = path?.state === "loading" ? "讀取走勢中…" : path?.note || "";
  const foot = drawn ? lastPriceHtml(path) : note ? dim(escapeHtml(note)) : isDaytrade(pair) && replayable ? dim("沒有這天的走勢資料") : "";
  return `<div class="account-story"><div class="account-story-head"><div><small>${when}</small><div class="account-story-name">${stockHtml(pair)}　${pairKindHtml(pair)}${drawn ? ` <small>${qtyText(pair.qty)} 股</small>` : ""}</div></div>
    <div class="account-story-profit">${profit(pair.profit)}${returnRate(pair.roi)}</div></div>
    ${drawn ? dayChartHtml(pair, path, width) : pairEnds(pair).map((end) => dealHtml(pair, end)).join("")}
    ${foot || replay ? `<div class="account-story-foot">${foot || "<span></span>"}${replay}</div>` : ""}</div>`;
}
