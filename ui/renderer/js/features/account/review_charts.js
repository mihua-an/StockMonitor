// 當沖's charts: SVG markup from the ledger service's figures, positions only. A mark says what it is in data-tip
// (its lines split by "|", shown by review_tooltip.js) and what a click on it does in data-account-do.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { escapeHtml } from "../../core/utility.js";
import { act } from "./page_markup.js";

export const LEFT = 58, RIGHT = 14, TOP = 14;

export const tip = (...lines) => `data-tip="${escapeHtml(lines.filter(Boolean).join("|"))}"`;
const toneOf = (value) => (value > 0 ? "is-up" : value < 0 ? "is-down" : "is-flat");
export const fixed = (value) => value.toFixed(1);

/** Round steps covering low..high, about `count` of them. */
export function ticksOf(low, high, count = 5) {
  const raw = (high - low || 1) / count, base = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((factor) => factor * base).find((value) => value >= raw);
  const ticks = [];
  for (let at = Math.ceil(low / step - 1e-9); at * step <= high + step * 1e-9; at += 1) ticks.push(at * step);
  return ticks;
}

export const linear = (low, high, from, to) => (value) => from + (value - low) / (high - low || 1) * (to - from);
/** Short waits are many and long ones few: the square root gives both room. */
const rooted = (high, from, to) => (value) => from + Math.sqrt(Math.min(value, high) / (high || 1)) * (to - from);

export const svg = (width, height, content, attrs = "") => `<svg class="account-chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${attrs}>${content}</svg>`;
export const rowLines = (ticks, y, right, text) => ticks.map((value) => `<line class="${value === 0 ? "account-chart-zero" : "account-chart-grid"}" x1="${LEFT}" x2="${right}" y1="${fixed(y(value))}" y2="${fixed(y(value))}"/><text x="${LEFT - 8}" y="${fixed(y(value) + 4)}" text-anchor="end">${text(value)}</text>`).join("");
const minuteTicks = (high) => [0, 5, 15, 30, 60, 120, 180, 240].filter((value) => value <= high);

/**
 * Every trade by how long it was held and what it returned. `points`: {id, x: minutes, y: return, tips}. `lit`: the ids
 * that stand out (null: all). `marks`: [{x, label, tone}] upright lines.
 */
export function holdScatterHtml(points, { width, height, lit, marks }) {
  if (!points.length) return emptyStateHtml("沒有交易");
  const right = width - RIGHT, bottom = height - 40, high = Math.max(60, ...points.map((point) => point.x));
  const x = rooted(high, LEFT + 8, right - 8), ys = points.map((point) => point.y), y = linear(Math.min(0, ...ys) * 1.06, Math.max(0, ...ys) * 1.1, bottom, TOP + 20);
  const dots = [...points].sort((a, b) => Number(lit?.has(a.id) ?? 0) - Number(lit?.has(b.id) ?? 0));
  return svg(width, height, `${rowLines(ticksOf(Math.min(0, ...ys), Math.max(0, ...ys)), y, right, (value) => `${Number((value * 100).toFixed(1))}%`)}
    ${minuteTicks(high).map((value) => `<text x="${fixed(x(value))}" y="${bottom + 18}" text-anchor="middle">${value}</text>`).join("")}
    <text x="${right}" y="${height - 6}" text-anchor="end">抱了幾分鐘</text>
    ${marks.map((mark, index) => `<line class="account-chart-median ${mark.tone}" x1="${fixed(x(mark.x))}" x2="${fixed(x(mark.x))}" y1="${TOP + 16}" y2="${bottom}"/><text class="account-chart-tag" x="${fixed(x(mark.x) + (index ? 6 : -6))}" y="${TOP + 10}" text-anchor="${index ? "start" : "end"}">${mark.label}</text>`).join("")}
    ${dots.map((point) => `<circle class="account-chart-dot ${toneOf(point.y)}${lit && !lit.has(point.id) ? " is-faded" : ""}" cx="${fixed(x(point.x))}" cy="${fixed(y(point.y))}" r="5" data-morph-key="dot:${point.id}" ${act("pick", `pair:${point.id}`)} ${tip(...point.tips)}/>`).join("")}`, "data-chart-nearest");
}

/** Every trade by when it was entered and how far something stood then. `points`: {id, x: minute of the day, y: move, profit, action, tips, on}. */
export function timeScatterHtml(points, { width, height }) {
  if (!points.length) return emptyStateHtml("沒有交易");
  const right = width - RIGHT, bottom = height - 30, x = linear(OPEN, CLOSE, LEFT + 8, right - 8), ys = points.map((point) => point.y), y = linear(Math.min(0, ...ys) * 1.06, Math.max(0, ...ys) * 1.06, bottom, TOP);
  return svg(width, height, `${rowLines(ticksOf(Math.min(0, ...ys), Math.max(0, ...ys)), y, right, (value) => `${Number((value * 100).toFixed(1))}%`)}
    ${[540, 570, 600, 660, 720, 780].map((minute) => `<text x="${fixed(x(minute))}" y="${bottom + 18}" text-anchor="middle">${clockText(minute)}</text>`).join("")}
    ${points.map((point) => `<circle class="account-chart-dot ${point.profit > 0 ? "is-won" : "is-lost"}${point.on ? " is-hovered" : ""}" cx="${fixed(x(point.x))}" cy="${fixed(y(point.y))}" r="5" data-morph-key="dot:${point.id}" ${point.action} ${tip(...point.tips)}/>`).join("")}`, "data-chart-nearest");
}

/**
 * Lines over dates. `series`: [{name, className, values}] on `dates` (a value may be null); `bands`: [{start, end, label}] shaded spans; `start`: where the axis
 * begins;
 * `text` reads a value. The upright line under the mouse reads every series out.
 */
export function dateLinesHtml(dates, series, { width, height, text, bands = [], start = dates[0], empty }) {
  if (dates.length < 2) return emptyStateHtml(empty);
  const right = width - RIGHT, bottom = height - 28, all = series.flatMap((line) => line.values).filter((value) => value !== null);
  const low = Math.min(0, ...all), high = Math.max(0, ...all), pad = (high - low) * 0.08;
  const from = Date.parse(start), to = Date.parse(dates.at(-1)), x = (date) => linear(from, to, LEFT, right)(Math.min(to, Math.max(from, Date.parse(date))));
  const y = linear(low, high + pad, bottom, TOP + (bands.length ? 20 : 6));
  const months = [...new Set([start, ...dates].map((date) => date.slice(0, 7)))].filter((month, index, list) => index === 0 || list.length < 9 || index % 2 === 0);
  const labelled = new Set();
  return svg(width, height, `${bands.map((band, index) => (x(band.end) - x(band.start) < 4 ? "" : `<rect class="account-chart-band${index % 2 ? " is-odd" : ""}${band.latest ? " is-latest" : ""}" x="${fixed(x(band.start))}" y="${TOP}" width="${fixed(x(band.end) - x(band.start))}" height="${bottom - TOP}"/><text class="${band.latest ? "account-chart-tag" : ""}" x="${fixed((x(band.start) + x(band.end)) / 2)}" y="${TOP + 14}" text-anchor="middle">${band.label}</text>`)).join("")}
    ${rowLines(ticksOf(low, high, 4), y, right, text)}
    ${months.map((month) => { const at = x(`${month}-01`); if (at < LEFT || at > right - 24 || labelled.has(Math.round(at / 34))) return ""; labelled.add(Math.round(at / 34)); return `<text x="${fixed(at)}" y="${height - 8}">${Number(month.slice(5))} 月</text>`; }).join("")}
    ${series.map((line) => `<path class="account-chart-series ${line.className}" d="${line.values.map((value, index) => (value === null ? "" : `${index && line.values[index - 1] !== null ? "L" : "M"}${fixed(x(dates[index]))} ${fixed(y(value))}`)).join("")}"/>`).join("")}
    ${dates.map((date, index) => {
      const before = index ? (x(dates[index - 1]) + x(date)) / 2 : x(date) - 3, after = index < dates.length - 1 ? (x(date) + x(dates[index + 1])) / 2 : right;
      return `<g class="account-chart-stop" ${tip(date, ...series.map((line) => (line.values[index] === null ? "" : `${line.name}　${text(line.values[index])}`)))}><rect x="${fixed(before)}" y="${TOP}" width="${fixed(Math.max(1, after - before))}" height="${bottom - TOP}"/><line class="account-chart-cross" x1="${fixed(x(date))}" x2="${fixed(x(date))}" y1="${TOP}" y2="${bottom}"/>${series.map((line) => (line.values[index] === null ? "" : `<circle class="${line.className}" cx="${fixed(x(date))}" cy="${fixed(y(line.values[index]))}" r="4"/>`)).join("")}</g>`;
    }).join("")}`);
}

/**
 * Upright bars on one zero line. `bars`: {key, label, value, tips, action, on, faded}; `line`: a level across them, {value, label}.
 */
export function columnsHtml(bars, { width, height, text, line = null, everyLabel = 1 }) {
  const right = width - RIGHT, bottom = height - 26, values = [...bars.map((bar) => bar.value), ...(line ? [line.value] : [])];
  const low = Math.min(0, ...values), high = Math.max(0, ...values), y = linear(low, high, bottom - 4, TOP + 6), step = (right - LEFT) / (bars.length || 1), thick = Math.max(1, Math.min(24, step - 2));
  return svg(width, height, `${rowLines(ticksOf(low, high, 4), y, right, text)}
    ${bars.map((bar, index) => {
      const at = LEFT + step * index, top = Math.min(y(bar.value), y(0)), tall = Math.max(1, Math.abs(y(bar.value) - y(0)));
      return `<g class="account-chart-column ${toneOf(bar.value)}${bar.on ? " is-on" : ""}${bar.faded ? " is-faded" : ""}" data-morph-key="bar:${bar.key}" ${bar.action} ${tip(...bar.tips)}><rect class="account-chart-hit" x="${fixed(at)}" y="${TOP}" width="${fixed(step)}" height="${bottom - TOP}"/><rect x="${fixed(at + (step - thick) / 2)}" y="${fixed(top)}" width="${fixed(thick)}" height="${fixed(tall)}" rx="${Math.min(3, thick / 3)}"/>${index % everyLabel === 0 && bar.label ? `<text x="${fixed(at + step / 2)}" y="${height - 8}" text-anchor="middle">${bar.label}</text>` : ""}</g>`;
    }).join("")}
    ${line ? `<line class="account-chart-level" x1="${LEFT}" x2="${right}" y1="${fixed(y(line.value))}" y2="${fixed(y(line.value))}"/><text class="account-chart-tag" x="${right}" y="${fixed(y(line.value) - 6)}" text-anchor="end">${line.label}</text>` : ""}`);
}

/** Rows of dots over one scale: {label, note, median, dots: [{key, x, tone, tips, action}]}; `text` reads a tick. */
export function dotRowsHtml(rows, { width, ticks, high, text, caption, reference = null }) {
  const from = 118, right = width - RIGHT - 6, tall = 66, height = rows.length * tall + 40, x = rooted(high, from, right);
  const placed = (dots) => {   // dots that would cover each other stand above and below
    const ends = [];
    return [...dots].sort((a, b) => a.x - b.x).map((dot) => {
      const at = x(dot.x), lane = ends.findIndex((end) => at - end >= 9), use = lane < 0 ? ends.length : lane;
      ends[use] = at;
      return { dot, at, lane: use % 5 };
    });
  };
  return svg(width, height, `${ticks.map((value) => `<line class="account-chart-grid" x1="${fixed(x(value))}" x2="${fixed(x(value))}" y1="6" y2="${height - 34}"/><text x="${fixed(x(value))}" y="${height - 18}" text-anchor="middle">${text(value)}</text>`).join("")}
    ${reference === null ? "" : `<line class="account-chart-zero" x1="${fixed(x(reference))}" x2="${fixed(x(reference))}" y1="6" y2="${height - 34}"/>`}
    <text x="${right}" y="${height - 3}" text-anchor="end">${caption}</text>
    ${rows.map((row, index) => {
      const middle = 6 + tall * index + tall / 2 - 2;
      return `<text class="account-chart-tag" x="0" y="${middle}">${row.label}</text><text class="account-chart-tag" x="0" y="${middle + 16}">${row.note}</text>
        ${placed(row.dots).map(({ dot, at, lane }) => `<circle class="account-chart-dot ${dot.tone}" cx="${fixed(at)}" cy="${fixed(middle + [0, -10, 10, -20, 20][lane])}" r="5" data-morph-key="step:${dot.key}" ${dot.action} ${tip(...dot.tips)}/>`).join("")}
        ${row.median === null ? "" : `<line class="account-chart-median" x1="${fixed(x(row.median))}" x2="${fixed(x(row.median))}" y1="${middle - 28}" y2="${middle + 28}"/>`}`;
    }).join("")}`, "data-chart-nearest");
}

const OPEN = 540, CLOSE = 810;
/** A minute of the day as HH:MM. */
export const clockText = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(Math.floor(minute % 60)).padStart(2, "0")}`;
/** A time known to the second (a minute with a part of one); on 1-minute bars the minute. */
export const momentText = (minute) => (Number.isInteger(minute) ? clockText(minute) : `${clockText(minute)}:${String(Math.floor((minute % 1) * 60 + 1e-6)).padStart(2, "0")}`);

/** Lines over minutes (the session's, or `span`), each point [minute, value read by `text`]; `beside`: the room kept at the right; `held`: the shaded [from, to] or null; `tips`: more words for its minutes. */
export function minuteLinesHtml(series, { width, height, beside = RIGHT, held = null, tone = "", tips = [], span = [OPEN, CLOSE], ticks = [540, 600, 660, 720, 780], tickText = clockText, text = (value) => `${Number((value * 100).toFixed(2))}%` }) {
  const right = width - beside, bottom = height - 24, all = series.flatMap((line) => line.points.map(([, value]) => value)), low = Math.min(0, ...all), high = Math.max(0, ...all);
  const x = linear(...span, LEFT, right), y = linear(low, high, bottom - 4, TOP);
  const read = series.map((line) => ({ ...line, at: new Map(line.points) })), minutes = [...new Set(series.flatMap((line) => line.points.map(([minute]) => minute)))].sort((a, b) => a - b), step = (right - LEFT) / (span[1] - span[0]);
  const shade = held ? `<rect class="account-chart-area ${tone}" x="${fixed(x(held[0]))}" y="${TOP}" width="${fixed(Math.max(2, x(held[1]) - x(held[0])))}" height="${bottom - TOP}"/>${held.map((minute) => `<line class="account-chart-deal ${tone}" x1="${fixed(x(minute))}" x2="${fixed(x(minute))}" y1="${TOP}" y2="${bottom}"/>`).join("")}` : "";
  return svg(width, height, `${shade}
    ${rowLines(ticksOf(low, high, 4), y, right, text)}
    ${ticks.map((minute) => `<text x="${fixed(x(minute))}" y="${height - 6}" text-anchor="${minute === span[0] ? "start" : "middle"}">${tickText(minute)}</text>`).join("")}
    ${series.map((line) => `<path class="account-chart-series ${line.className}" d="${line.points.map(([minute, value], index) => `${index ? "L" : "M"}${fixed(x(minute))} ${fixed(y(value))}`).join("")}"/>`).join("")}
    ${minutes.map((minute) => `<g class="account-chart-stop" ${tip(tickText(minute), ...read.map((line) => (line.at.has(minute) ? `${line.name}　${text(line.at.get(minute))}` : "")), ...(held && minute >= held[0] && minute <= held[1] ? tips : []))}><rect x="${fixed(x(minute) - step / 2)}" y="${TOP}" width="${fixed(step)}" height="${bottom - TOP}"/><line class="account-chart-cross" x1="${fixed(x(minute))}" x2="${fixed(x(minute))}" y1="${TOP}" y2="${bottom}"/></g>`).join("")}`);
}

/** Days as rows of the session's clock, each holding a bar from its entry to its exit. `days`: {date, action, on, tail, holdings: [{entry, exit, label, profit, tips}]}. */
export function dayTimelineHtml(days, { width }) {
  const from = 92, right = width - 210, tall = 34, x = linear(OPEN, CLOSE, from, right);
  let top = 24;
  const rows = days.map((day) => {
    const ends = [], bars = day.holdings.map((holding) => {   // holdings at the same time stand in lanes
      const lane = ends.findIndex((end) => holding.entry >= end), use = lane < 0 ? ends.length : lane;
      ends[use] = holding.exit;
      return { holding, use };
    });
    const height = tall + (ends.length - 1) * 20, y = top;
    top += height;
    return `<g class="account-chart-day${day.on ? " is-on" : ""}" data-morph-key="line:${day.date}" ${day.action}><rect class="account-chart-hit" x="0" y="${y}" width="${width}" height="${height}"/><line class="account-chart-grid" x1="0" x2="${width}" y1="${y + height}" y2="${y + height}"/>
      <text class="account-chart-tag" x="8" y="${y + 21}">${day.date.slice(5)}</text>
      ${bars.map(({ holding, use }) => {
        const start = x(holding.entry), wide = Math.max(5, x(holding.exit) - start - 2), at = y + 8 + use * 20;
        return `<g class="account-chart-holding ${toneOf(holding.profit)}" ${tip(...holding.tips)}><rect x="${fixed(start)}" y="${at}" width="${fixed(wide)}" height="18" rx="4"/>${wide > 20 ? `<text x="${fixed(start + wide / 2)}" y="${at + 13}" text-anchor="middle">${holding.label}</text>` : ""}</g>`;
      }).join("")}
      <text class="account-chart-tag account-chart-amount ${toneOf(day.profit)}" x="${right + 74}" y="${y + 21}" text-anchor="end">${day.amount}</text><text class="account-chart-tag" x="${right + 86}" y="${y + 21}">${day.reason}</text></g>`;
  }).join("");
  return svg(width, top + 4, `${[540, 600, 660, 720, 780].map((minute) => `<text x="${fixed(x(minute))}" y="14">${minute / 60}:00</text><line class="account-chart-grid" x1="${fixed(x(minute))}" x2="${fixed(x(minute))}" y1="20" y2="${top}"/>`).join("")}${rows}`);
}

const SHARE_STRENGTH = [76, 60, 46, 34, 24];
/** A part's colour: whether it made or lost money, each part after the first a step darker. */
export const shareOf = ({ profit }, index) => ({ className: `is-share${profit > 0 ? " is-up" : profit < 0 ? " is-down" : ""}`, style: `--account-share:${SHARE_STRENGTH[index]}%` });
/** Parts of one whole as a bar. `parts`: {count, profit, action, tips, on}. */
export function sharesBarHtml(parts) {
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  return `<div class="account-shares">${parts.map((part, index) => (part.count ? `<button type="button" class="${shareOf(part, index).className}${part.on ? " is-on" : ""}" style="flex-grow:${part.count};${shareOf(part, index).style}" ${part.action} ${tip(...part.tips)}>${Math.round(part.count / total * 100)}%</button>` : "")).join("")}</div>`;
}

/** The bar with its key under it: a part has a `label` and a `note` too. */
export function sharesHtml(parts) {
  if (!parts.some((part) => part.count)) return emptyStateHtml("還沒有走勢，先補齊走勢才能判斷");
  return `${sharesBarHtml(parts)}
    <div class="account-shares-key">${parts.map((part, index) => `<button type="button"${part.on ? ' class="is-on"' : ""} ${part.count ? part.action : "disabled"}><i class="${shareOf(part, index).className}" style="${shareOf(part, index).style}"></i><span>${part.label}</span><b>${part.count} 筆</b>${part.note}</button>`).join("")}</div>`;
}
