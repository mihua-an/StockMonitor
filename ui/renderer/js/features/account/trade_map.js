// 個股數據's chart of one stock's trades: ▲ a buy, ▼ a sell, at its time and price, larger for a larger amount.
import { isBuyAction } from "./trade_semantics.js";

const HEIGHT = 190, LEFT = 52, TOP = 12, BOTTOM = HEIGHT - 24, DAY_MS = 86_400_000;

function axisValues(low, high, count = 4) {
  const raw = (high - low || 1) / count, base = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((factor) => factor * base).find((value) => value >= raw);
  const values = [];
  for (let value = Math.ceil(low / step) * step; value <= high + step / 1e6; value += step) values.push(Math.round(value * 1e4) / 1e4);
  return values;
}

/** `trades` in any order; `width` pixels wide. */
export function tradeMapHtml(trades, width) {
  const days = trades.map((trade) => trade.date).sort(), prices = trades.map((trade) => trade.avg_price), right = width - 14;
  const low = Math.min(...prices), high = Math.max(...prices), pad = (high - low || high * 0.02) * 0.08, most = Math.max(...trades.map((trade) => trade.gross_amount));
  const from = Date.parse(days[0]), to = Math.max(Date.parse(days.at(-1)), from + DAY_MS);
  const x = (date, time = "") => LEFT + 6 + (Date.parse(date) + (Number(time.slice(0, 2)) || 0) / 24 * DAY_MS - from) / (to + DAY_MS - from) * (right - LEFT - 12);
  const y = (value) => BOTTOM - (value - low + pad) / (high - low + pad * 2) * (BOTTOM - TOP);
  const months = [...new Set(days.map((day) => day.slice(0, 7)))];
  const mark = (trade) => {
    const buy = isBuyAction(trade.action), size = 4 + 4 * Math.sqrt(trade.gross_amount / most), side = buy ? -1 : 1, a = x(trade.date, trade.time || ""), b = y(trade.avg_price);
    return `<path class="account-chart-mark ${buy ? "is-up" : "is-down"}" d="M${(a - size).toFixed(1)} ${(b - side * size * 0.8).toFixed(1)}L${(a + size).toFixed(1)} ${(b - side * size * 0.8).toFixed(1)}L${a.toFixed(1)} ${(b + side * size).toFixed(1)}Z"/>`;
  };
  return `<svg class="account-chart" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">
    ${axisValues(low, high).map((value) => `<line class="account-chart-grid" x1="${LEFT}" x2="${right}" y1="${y(value).toFixed(1)}" y2="${y(value).toFixed(1)}"/><text x="${LEFT - 8}" y="${(y(value) + 4).toFixed(1)}" text-anchor="end">${value.toLocaleString("en-US")}</text>`).join("")}
    ${months.map((month) => { const at = Math.max(LEFT, x(`${month}-01`)); return at < right - 24 ? `<text x="${at.toFixed(1)}" y="${HEIGHT - 6}">${Number(month.slice(5))} 月</text>` : ""; }).join("")}
    ${[...trades].reverse().map(mark).join("")}</svg>`;
}

export const tradeMapLegendHtml = () => '<div class="account-chart-legend"><span class="is-up">▲</span> 買進<span class="is-down">▼</span> 賣出</div>';
