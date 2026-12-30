// 首頁's cumulative realized profit: one line over the trading days, the point under the mouse read out beside it.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { money } from "./account_format.js";

const HEIGHT = 210, LEFT = 64, TOP = 10, BOTTOM = HEIGHT - 24;
const LABEL_GAP = 14;

/** One round value between the two ends, for the axis; null where 0 already stands in the middle of the range. */
function middleValue(high, low, zeroShown) {
  const span = high - low || 1, zeroAt = high / span;
  if (zeroShown && zeroAt > 0.25 && zeroAt < 0.75) return null;
  const raw = span / 8, base = 10 ** Math.floor(Math.log10(raw)), step = [5, 2, 1].map((factor) => factor * base).find((value) => value <= raw);
  return Math.round((high + low) / 2 / step) * step;
}

function geometry(curve, width) {
  const totals = curve.map((point) => point.total), low = Math.min(0, ...totals), high = Math.max(0, ...totals), right = width - 10;
  const from = Date.parse(curve[0].date), to = Math.max(Date.parse(curve.at(-1).date), from + 86_400_000);
  return { low, high, right, x: (date) => LEFT + (Date.parse(date) - from) / (to - from) * (right - LEFT), y: (value) => BOTTOM - (value - low) / (high - low || 1) * (BOTTOM - TOP) };
}

/** The index of the day nearest to `x` (a chart coordinate). */
export function curveIndexAt(curve, width, x) {
  const at = geometry(curve, width).x;
  return curve.reduce((best, point, index) => (Math.abs(at(point.date) - x) < Math.abs(at(curve[best].date) - x) ? index : best), 0);
}

/** `curve`: [{date, profit, total}], oldest first; `hover`: the index read out, or null. */
export function profitCurveHtml(curve, width, hover = null) {
  if (!curve.length) return emptyStateHtml("這段期間沒有已實現交易");
  const { low, high, right, x, y } = geometry(curve, width);
  const at = (value) => y(value).toFixed(1);
  const zeroFits = Math.min(y(0) - y(high), y(low) - y(0)) >= LABEL_GAP, labels = [...new Set([high, ...(zeroFits ? [0] : []), low])];
  const middle = middleValue(high, low, zeroFits), middleShown = middle !== null && labels.every((value) => Math.abs(y(value) - y(middle)) >= LABEL_GAP);
  if (middleShown) labels.push(middle);
  const months = [...new Set(curve.map((point) => point.date.slice(0, 7)))].filter((month, index, all) => all.length < 9 || index % 2 === 0);
  const line = curve.map((point, index) => `${index ? "L" : "M"}${x(point.date).toFixed(1)} ${at(point.total)}`).join("");
  const last = curve.at(-1), tone = last.total >= 0 ? "is-up" : "is-down", point = hover === null ? null : curve[hover];
  const dot = (item) => `<circle class="account-chart-point ${tone}" cx="${x(item.date).toFixed(1)}" cy="${at(item.total)}" r="4"/>`;
  return `<svg class="account-chart" data-account-curve="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}"><line class="account-chart-zero" x1="${LEFT}" x2="${right}" y1="${at(0)}" y2="${at(0)}"/>
    ${middleShown ? `<line class="account-chart-grid" x1="${LEFT}" x2="${right}" y1="${at(middle)}" y2="${at(middle)}"/>` : ""}
    ${labels.map((value) => `<text x="${LEFT - 8}" y="${(y(value) + 4).toFixed(1)}" text-anchor="end">${value < 0 ? "-" : ""}${money(value)}</text>`).join("")}
    ${months.map((month) => { const start = Math.max(LEFT, x(`${month}-01`)); return start < right - 24 ? `<text x="${start.toFixed(1)}" y="${HEIGHT - 6}">${Number(month.slice(5))} 月</text>` : ""; }).join("")}
    <path class="account-chart-area ${tone}" d="${line}L${x(last.date).toFixed(1)} ${at(0)}L${x(curve[0].date).toFixed(1)} ${at(0)}Z"/><path class="account-chart-line is-held ${tone}" d="${line}"/>${dot(last)}
    ${point ? `<line class="account-chart-cross" x1="${x(point.date).toFixed(1)}" x2="${x(point.date).toFixed(1)}" y1="${TOP}" y2="${BOTTOM}"/>${dot(point)}` : ""}</svg>`;
}
