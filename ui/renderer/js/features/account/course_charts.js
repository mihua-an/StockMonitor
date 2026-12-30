// 當沖's charts of trades minute by minute (service/account/daytrade_progress.py): shares of the trades over time, what they
// usually stood at, and one trade's own minutes. A filled area says its side by amber and blue, which a colour-weak eye
// tells apart (account.css .account-course); a mark says what it is in data-tip.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { LEFT, RIGHT, TOP, clockText, fixed, linear, rowLines, svg, ticksOf, tip } from "./review_charts.js";

/** The room at the right for what an area is called. */
const NAMES = 116, NAME_ROOM = 34;
const percentTicks = [0, 0.25, 0.5, 0.75, 1], percentAt = (value) => `${Math.round(value * 100)}%`;
/** An area's strength on the dark ground, in percent. */
const strengthOf = (strength) => ` style="--account-share:${strength}%"`;
const pathOf = (points) => points.map(([x, y], index) => `${index ? "L" : "M"}${fixed(x)} ${fixed(y)}`).join("");
/** The last one ends at the chart's edge when it stands there. */
const xTexts = (ticks, x, y, text, right) => ticks.map((value, index) => `<text x="${fixed(x(value))}" y="${y}" text-anchor="${!index ? "start" : right - x(value) < 12 ? "end" : "middle"}">${text(value)}</text>`).join("");

/** Round minutes up to `high`, about as many as there is room for. */
export function minuteSteps(high, width) {
  const step = [1, 2, 5, 10, 15, 30, 60].find((value) => high / value <= width / 62) || 60;
  return Array.from({ length: Math.floor(high / step) + 1 }, (_, index) => index * step);
}

/** Upright strips that read their minute out, a click on one being `action(at)`; `dots(index)`: [y, class] on its line. */
function stopsHtml(xs, x, { right, bottom, tips, action = () => "", dots = () => [] }) {
  return xs.map((at, index) => {
    const from = index ? (x(xs[index - 1]) + x(at)) / 2 : x(at), to = index < xs.length - 1 ? (x(at) + x(xs[index + 1])) / 2 : right;
    return `<g class="account-chart-stop" ${action(at)} ${tip(...tips(index))}><rect x="${fixed(from)}" y="${TOP}" width="${fixed(Math.max(1, to - from))}" height="${bottom - TOP}"/><line class="account-chart-cross" x1="${fixed(x(at))}" x2="${fixed(x(at))}" y1="${TOP}" y2="${bottom}"/>${dots(index).map(([y, className]) => `<circle class="${className}" cx="${fixed(x(at))}" cy="${fixed(y)}" r="4"/>`).join("")}</g>`;
  }).join("");
}
const markHtml = (at, x, bottom) => (at === null ? "" : `<line class="account-chart-level" x1="${fixed(x(at))}" x2="${fixed(x(at))}" y1="${TOP}" y2="${bottom}"/>`);

/**
 * Shares of one whole over `xs`, stacked from the bottom. `layers`: {label, note, tone, strength, values}, every x's values
 * adding up to `whole`; `edge`: how many layers from the bottom the white line runs over; `mark`: the x chosen.
 */
export function areasHtml(layers, xs, { width, height, whole, ticks, tickText, tips, action, edge = 0, mark = null }) {
  if (!whole) return emptyStateHtml("沒有符合的交易");
  const right = width - NAMES, bottom = height - 26, x = linear(xs[0], xs.at(-1), LEFT, right), y = linear(0, 1, bottom, TOP);
  const tops = [xs.map(() => 0)];
  layers.forEach((layer) => tops.push(layer.values.map((value, index) => tops.at(-1)[index] + value)));
  const line = (level) => xs.map((at, index) => [x(at), y(tops[level][index] / whole)]);
  let last = Infinity;
  const names = layers.map((layer, index) => {
    const count = layer.values.at(-1), middle = y((tops[index].at(-1) + count / 2) / whole), at = Math.min(middle, last - NAME_ROOM);
    if (!count) return "";
    last = at;
    return `<text class="account-chart-tag" x="${right + 8}" y="${fixed(at)}">${count} 筆</text><text x="${right + 8}" y="${fixed(at + 14)}">${layer.label}</text>`;
  }).join("");
  return svg(width, height, `${layers.map((layer, index) => `<path class="account-chart-share ${layer.tone}"${strengthOf(layer.strength)} d="${pathOf(line(index + 1))}${pathOf(line(index).reverse()).replace("M", "L")}Z"/>`).join("")}
    ${percentTicks.map((value) => `<text x="${LEFT - 8}" y="${fixed(y(value) + 4)}" text-anchor="end">${percentAt(value)}</text>`).join("")}
    ${xTexts(ticks, x, height - 8, tickText, right + NAMES)}
    ${edge ? `<path class="account-chart-series" d="${pathOf(line(edge))}"/>` : ""}${names}${markHtml(mark, x, bottom)}
    ${stopsHtml(xs, x, { right, bottom, tips, action, dots: (index) => (edge ? [[y(tops[edge][index] / whole), ""]] : []) })}`);
}

/** The shares of the chosen minute on their lines, the highest first; one close under another is said below its point. */
function saidHtml(points, at, y, right) {
  let above = -Infinity;
  return [...points].sort((a, b) => b.share - a.share).map(({ tone, share }) => {
    const here = y(share), below = here - above < 24;
    above = here;
    return `<circle class="account-chart-point ${tone}" cx="${fixed(at)}" cy="${fixed(here)}" r="5"/><text class="account-chart-tag account-chart-said" x="${fixed(at)}" y="${fixed(below ? here + 20 : Math.max(TOP + 10, here - 10))}" text-anchor="${right - at < 16 ? "end" : "middle"}">${percentAt(share)}</text>`;
  }).join("");
}

/** Shares of some trades over minutes. `series`: {name, tone, points: [[minute, share]]}. */
export function shareLinesHtml(series, { width, height, high, mark, tips, action }) {
  if (!series.some((line) => line.points.length)) return emptyStateHtml("沒有符合的交易");
  const right = width - RIGHT, bottom = height - 26, x = linear(0, high, LEFT, right), y = linear(0, 1, bottom, TOP + 4);
  const minutes = [...new Set(series.flatMap((line) => line.points.map(([minute]) => minute)))].sort((a, b) => a - b), read = series.map((line) => new Map(line.points));
  return svg(width, height, `${rowLines(percentTicks, y, right, percentAt)}${xTexts(minuteSteps(high, width), x, height - 8, (value) => (value ? `${value} 分` : "0"), right)}
    ${series.map((line) => (line.points.length ? `<path class="account-chart-way ${line.tone}" d="${pathOf(line.points.map(([minute, share]) => [x(minute), y(share)]))}"/>` : "")).join("")}
    ${markHtml(mark, x, bottom)}${saidHtml(series.flatMap((line, index) => (read[index].has(mark) ? [{ tone: line.tone, share: read[index].get(mark) }] : [])), x(mark), y, right)}
    ${stopsHtml(minutes, x, { right, bottom, action, tips: (index) => tips(minutes[index]), dots: (index) => series.flatMap((line, at) => (read[at].has(minutes[index]) ? [[y(read[at].get(minutes[index])), line.tone]] : [])) })}`);
}

/** Groups by what is in the middle of each, over the half of it around that. `groups`: {label, tone, low, middle, high}, a value a minute. */
export function bandsHtml(groups, { width, height, high, text, mark, action }) {
  if (!groups.length) return emptyStateHtml("沒有符合的交易");
  const right = width - RIGHT, bottom = height - 26, minutes = Array.from({ length: high + 1 }, (_, minute) => minute), values = groups.flatMap((group) => [group.low, group.high].flatMap((line) => line.slice(0, high + 1)));
  const least = Math.min(0, ...values), most = Math.max(0, ...values), x = linear(0, high, LEFT, right), y = linear(least, most, bottom - 4, TOP + 4), line = (list) => minutes.map((minute) => [x(minute), y(list[minute])]);
  return svg(width, height, `${groups.map((group) => `<path class="account-chart-share is-seen-through ${group.tone}" d="${pathOf(line(group.high))}${pathOf(line(group.low).reverse()).replace("M", "L")}Z"/>`).join("")}
    ${rowLines(ticksOf(least, most, 5), y, right, text)}${xTexts(minuteSteps(high, width), x, height - 8, (value) => (value ? `${value} 分` : "0"), right)}
    ${groups.map((group) => `<path class="account-chart-way ${group.tone}" d="${pathOf(line(group.middle))}"/>`).join("")}${markHtml(mark, x, bottom)}
    ${stopsHtml(minutes, x, { right, bottom, action, tips: (minute) => [`${minute} 分`, ...groups.flatMap((group) => [`${group.label} ${text(group.middle[minute])}`, `一半 ${text(group.low[minute])} ～ ${text(group.high[minute])}`])],
      dots: (minute) => groups.map((group) => [y(group.middle[minute]), group.tone]) })}`);
}

/** What all of the trades made together at each minute of the day, from the minute `from`. */
export function dayTotalHtml(values, from, { width, height, text, tips }) {
  const right = width - RIGHT, bottom = height - 26, minutes = values.map((_value, index) => from + index), least = Math.min(0, ...values), most = Math.max(0, ...values);
  const x = linear(minutes[0], minutes.at(-1), LEFT, right), y = linear(least, most, bottom - 4, TOP + 4), line = values.map((value, index) => [x(minutes[index]), y(value)]), zero = y(0);
  const sides = [["is-up", TOP, zero - TOP], ["is-down", zero, bottom - zero]];
  return svg(width, height, `<defs>${sides.map(([tone, top, tall]) => `<clipPath id="account-total-${tone}"><rect x="0" y="${fixed(top)}" width="${width}" height="${fixed(Math.max(0, tall))}"/></clipPath>`).join("")}</defs>
    ${sides.map(([tone]) => `<path class="account-chart-share is-seen-through ${tone}" clip-path="url(#account-total-${tone})" d="${pathOf(line)}L${fixed(right)} ${fixed(zero)}L${LEFT} ${fixed(zero)}Z"/><path class="account-chart-way ${tone}" clip-path="url(#account-total-${tone})" d="${pathOf(line)}"/>`).join("")}
    ${rowLines(ticksOf(least, most, 5), y, right, text)}${xTexts([540, 570, 600, 660, 720, 780], x, height - 8, clockText, right)}
    ${stopsHtml(minutes, x, { right, bottom, tips, dots: (index) => [[y(values[index]), values[index] < 0 ? "is-down" : "is-up"]] })}`);
}

/** Bars of what a rule bettered over what it worsened, the line of both together over them. `bars`: {key, label, better, worse, on, action, tips}. */
export function betterWorseHtml(bars, { width, height, text }) {
  const right = width - RIGHT, bottom = height - 26, least = Math.min(0, ...bars.map((bar) => bar.worse)), most = Math.max(0, ...bars.map((bar) => bar.better));
  const y = linear(least, most, bottom - 4, TOP + 6), step = (right - LEFT) / bars.length, wide = Math.max(2, Math.min(28, step - 3)), middle = (index) => LEFT + step * (index + 0.5);
  const rect = (value, index, tone) => `<rect class="${tone}" x="${fixed(middle(index) - wide / 2)}" y="${fixed(Math.min(y(value), y(0)))}" width="${fixed(wide)}" height="${fixed(Math.abs(y(value) - y(0)))}" rx="${Math.min(3, wide / 3)}"/>`;
  return svg(width, height, `${rowLines(ticksOf(least, most, 4), y, right, text)}
    ${bars.map((bar, index) => `<g class="account-chart-pair${bar.on ? " is-on" : ""}" data-morph-key="bar:${bar.key}" ${bar.action} ${tip(...bar.tips)}><rect class="account-chart-hit" x="${fixed(LEFT + step * index)}" y="${TOP}" width="${fixed(step)}" height="${bottom - TOP}"/>${rect(bar.better, index, "is-up")}${rect(bar.worse, index, "is-down")}${bar.label ? `<text class="${bar.on ? "account-chart-tag" : ""}" x="${fixed(middle(index))}" y="${height - 8}" text-anchor="middle">${bar.label}</text>` : ""}</g>`).join("")}
    <path class="account-chart-series account-chart-over" d="${pathOf(bars.map((bar, index) => [middle(index), y(bar.better + bar.worse)]))}"/>
    ${bars.map((bar, index) => `<circle class="account-chart-net${bar.on ? " is-on" : ""}" cx="${fixed(middle(index))}" cy="${fixed(y(bar.better + bar.worse))}" r="${bar.on ? 5 : 2.5}"/>`).join("")}`);
}

const TONES = { w: "is-up", f: "is-flat", l: "is-down" };

/** A trade's minutes as bars from its entry, each what leaving then would have made: the row of a list. */
export function smallMinutesHtml({ at, peaks, states }, { width, height }) {
  const least = Math.min(0, ...at), most = Math.max(1, ...at, ...peaks), step = Math.min(6, width / at.length), y = linear(least, most, height - 1, 1), zero = y(0);
  const bars = { w: "", f: "", l: "" };
  at.forEach((value, index) => { bars[states[index]] += `M${fixed(index * step)} ${fixed(zero)}H${fixed(index * step + Math.max(0.8, step - 1))}V${fixed(value ? y(value) : zero + 1)}H${fixed(index * step)}Z`; });
  return `<svg class="account-minutes" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">${Object.entries(bars).map(([state, path]) => (path ? `<path class="${TONES[state]}" d="${path}"/>` : "")).join("")}<line class="account-chart-zero" x1="0" x2="${width}" y1="${fixed(zero)}" y2="${fixed(zero)}"/></svg>`;
}

/** The same large: with the most it touched within a minute it did not end ahead in, and its turns. `opened`: its entry as a minute of the day; `turns`: [minute, label]. */
export function minutesHtml({ at, peaks, states }, { width, height, text, opened, turns }) {
  const right = width - RIGHT, bottom = height - 40, least = Math.min(0, ...at), most = Math.max(0, ...at, ...peaks), step = (right - LEFT) / at.length, y = linear(least, most, bottom - 4, TOP + 22), x = (minute) => LEFT + minute * step, thick = Math.max(1, step - 1);
  const rect = (index, value, className) => `<rect class="${className}" x="${fixed(x(index))}" y="${fixed(Math.min(y(value), y(0)))}" width="${fixed(thick)}" height="${fixed(Math.max(1, Math.abs(y(value) - y(0))))}"/>`;
  const placed = [];   // names that would cover each other stand on the next line
  const names = turns.map(([minute, label]) => {
    const here = x(minute), row = placed.filter((other) => Math.abs(other - here) < 84).length;
    placed.push(here);
    const near = here > right - 90;
    return `<line class="account-chart-level" x1="${fixed(here)}" x2="${fixed(here)}" y1="${TOP}" y2="${bottom}"/><text class="account-chart-tag account-chart-said" x="${fixed(here + (near ? -5 : 5))}" y="${TOP + 10 + (row % 3) * 14}" text-anchor="${near ? "end" : "start"}">${label}</text>`;
  }).join("");
  return svg(width, height, `${rowLines(ticksOf(least, most, 4), y, right, text)}
    ${at.map((value, index) => `${peaks[index] > 0 && states[index] !== "w" ? rect(index, peaks[index], "account-chart-minute is-up is-touched") : ""}${rect(index, value, `account-chart-minute ${TONES[states[index]]}`)}`).join("")}
    ${minuteSteps(at.length - 1, width).map((minute) => `<text x="${fixed(x(minute) + thick / 2)}" y="${height - 22}" text-anchor="middle">${minute} 分</text><text x="${fixed(x(minute) + thick / 2)}" y="${height - 8}" text-anchor="middle">${clockText(opened + minute)}</text>`).join("")}${names}
    ${at.map((value, index) => `<g class="account-chart-stop" ${tip(`${index} 分　${clockText(opened + index)}`, text(value), peaks[index] > 0 && states[index] !== "w" ? `最高 ${text(peaks[index])}` : "")}><rect x="${fixed(x(index))}" y="${TOP}" width="${fixed(step)}" height="${bottom - TOP}"/></g>`).join("")}`);
}
