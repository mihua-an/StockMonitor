// 當沖's 盤別: the kinds of day the 當沖 was entered in -- how far 大盤, the industry and the stock stood from their last
// close, and at what time (service/account/daytrade_boards.py). Choosing any of them leaves the trades that were like it.
import { emptyStateHtml } from "../../core/load_state_view.js";
import { MISSING, minutesText, percentText, profit } from "./account_format.js";
import { pageState } from "./account_state.js";
import { LONG_SHORT, WON_LOST, countBarHtml, groupRowHtml, groupTradesHtml, isGroup, pickGroup, shareText } from "./daytrade_rows.js";
import { ledgerRead } from "./ledger_reads.js";
import { KIND_LABELS, act, headHtml, heatOf, linkHtml, panelHtml, pendingHtml, segmentsHtml } from "./page_markup.js";
import { clockText, timeScatterHtml, tip } from "./review_charts.js";
import { countedParams, inner, noteHtml, tilesHtml, wordsOf } from "./review_parts.js";

const state = pageState.daytrade;
const WHEN = [["entry", "進場當下"], ["close", "當天收盤"]];
const SHOWN = 10;
/** The bands of a move in the ledger's order (daytrade_boards.py): those before this one fell, those after it rose. */
const FLAT = 3;
/** Words that say up or down, in the colour the App's settings give it; a flat one has none. */
const movedHtml = (words, way) => (way ? `<span class="${way > 0 ? "price-up" : "price-down"}">${words}</span>` : words);
const kindHtml = (kind, moves) => moves.map(({ label }, index) => movedHtml(`${label}${kind[index]}`, { 漲: 1, 跌: -1 }[kind[index]] || 0)).join("、");
const SHAPE = "_shape";
/** 開高走低: each half in its own direction's colour. `shape`: "1-1", the ledger's name of it. */
function shapeHtml(shape, label) {
  const [opened, went] = shape.match(/-?\d/g).map(Number);
  return movedHtml(label.slice(0, 2), opened) + movedHtml(label.slice(2), went);
}
/** What a value of a trait is called on the page. */
const valueHtml = (key, value, moves) => (key.endsWith(SHAPE) ? shapeHtml(value.key, value.label) : key === "kind" ? kindHtml(value.key, moves) : key === "time" ? value.label : movedHtml(value.label, Number(value.key) - FLAT));
const choiceOf = (key, value) => act("board", `${key}|${value}`);

function sidePanel(side, moves) {
  const { count, wins, win_rate: rate, profit: made, minute, typical, up } = side;
  return panelHtml(`${headHtml(`${KIND_LABELS[side.key]}　${count} 筆`, profit(made))}${count ? tilesHtml([
    ...moves.map(({ key, label }) => [`${label}中間值`, typical[key] === null ? MISSING : movedHtml(signed(typical[key]), typical[key])]), ...moves.map(({ key, label }) => [`${label}漲時進場`, percentText(up[key], 0)]),
    ["進場時間", minute === null ? MISSING : clockText(minute)], ["勝率", percentText(rate)], ["賺錢", `${wins} 筆`]]) : emptyStateHtml("沒有交易")}`);
}

function rowsHtml(key, values, asked, moves, wide = false) {
  const most = Math.max(...values.map((value) => value.count));
  return values.map((value) => groupRowHtml({ key: `board:${key}:${value.key}`, label: valueHtml(key, value, moves), wide, count: value.count, most, share: value.share, wins: value.wins, amount: value.profit, on: asked[key] === value.key, action: choiceOf(key, value.key),
    tips: [value.label, `${value.count} 筆　賺錢 ${value.wins} 筆`, wordsOf(value.profit), value.minute === null ? "" : `一般 ${clockText(Math.round(value.minute))} 進場`] })).join("");
}

/** The values of a trait with their 多單 and 空單 apart: a side leaves the trades of that side on such a day, the name both. */
function sidesHtml(trait, kinds, moves, asked) {
  const most = Math.max(...kinds.map((kind) => kind.count)), rate = ({ count, wins }) => (count ? `勝 ${percentText(wins / count, 0)}` : "");
  const side = (kind, key) => { const { count, profit: made } = kind[key]; return `<button type="button" class="account-kind-side" ${count ? act("boardSide", `${trait}|${kind.key}|${key}`) : "disabled"}><span>${count} 筆</span><span>${rate(kind[key])}</span><b>${profit(made)}</b></button>`; };
  const rows = kinds.map((kind) => `<div class="account-kind${asked[trait] === kind.key ? " is-on" : ""}" data-morph-key="board:${trait}:${kind.key}"><button type="button" class="account-kind-name" aria-pressed="${asked[trait] === kind.key}" ${kind.count || asked[trait] === kind.key ? choiceOf(trait, kind.key) : "disabled"}><span>${valueHtml(trait, kind, moves)}</span>${countBarHtml(kind.long.count, kind.short.count, most)}</button>
    ${side(kind, "long")}${side(kind, "short")}<span class="account-kind-side is-both"><span>${kind.count} 筆</span><span>${shareText(kind.share)}</span><span>${rate(kind)}</span><b>${profit(kind.profit)}</b></span></div>`).join("");
  return `<div class="account-kind is-head"><span></span><span>${KIND_LABELS.long}</span><span>${KIND_LABELS.short}</span><span>合計</span></div>${rows}`;
}

function gridPanel({ grids, moves, asked }) {
  const move = moves.find(({ key }) => key === state.over), rows = grids[state.over], most = Math.max(...rows.flatMap((row) => row.cells.map((cell) => Math.abs(cell?.profit || 0))));
  const body = rows.map((row) => `<span>${row.label}</span>${row.cells.map((cell, index) => {
    if (!cell) return "<i></i>";
    const heat = heatOf(cell.profit, most), value = move.values[index], on = asked.time === row.label && asked[state.over] === value.key;
    return `<button type="button" class="${heat.className}${on ? " is-on" : ""}"${heat.style} ${act("boardCell", `${row.label}|${state.over}|${value.key}`)} ${tip(`${row.label}　${move.label}${value.label}`, `${cell.count} 筆　賺錢 ${cell.wins} 筆`, wordsOf(cell.profit))}>${cell.count} 筆 ${cell.profit > 0 ? "▲" : cell.profit < 0 ? "▼" : ""}</button>`;
  }).join("")}`).join("");
  return panelHtml(`${headHtml(`進場時間 × ${move.label}`, '<span class="account-key"><i class="is-won"></i>▲ 合計賺<i class="is-lost"></i>▼ 合計賠</span>')}<div class="account-heat" style="--account-heat-columns:${move.values.length}"><span></span>${move.values.map((value) => `<span>${valueHtml(move.key, value, moves)}</span>`).join("")}${body}</div>`);
}

export function boardsTab(review, { width, narrow }) {
  const { scope } = state, read = ledgerRead("daytradeBoards", "/daytrade-review/boards", { ...countedParams(), when: state.when, ...state.board });
  if (read.state !== "ready") return pendingHtml(read);
  const { data } = read, { asked, moves, sides, kinds, shapes, times, dots, pairs, unknown, no_industry: bare } = data, shownSides = sides.filter(({ key }) => scope === "all" || key === scope), move = moves.find(({ key }) => key === state.over);
  const shapeOf = (key, value) => { const found = shapes.find((item) => key === `${item.key}${SHAPE}`); return found.label + valueHtml(key, found.values.find((item) => item.key === value), moves); };
  const nameOf = (key, value) => (key.endsWith(SHAPE) ? shapeOf(key, value) : key === "kind" ? kindHtml(value, moves) : key === "time" ? value : `${moves.find((item) => item.key === key).label}${valueHtml(key, moves.find((item) => item.key === key).values.find((item) => item.key === value), moves)}`);
  const names = Object.entries(asked).map(([key, value]) => ({ key, value, label: nameOf(key, value) }));
  const byId = new Map(pairs.map((pair) => [pair.id, pair])), room = narrow || scope === "all" ? inner(width) : inner(Math.floor((width - 14) * 0.44));
  const shape = shapes.find(({ key }) => key === state.over), points = dots.filter((dot) => dot[state.over] !== null && byId.has(dot.id)).map((dot) => {
    const pair = byId.get(dot.id), label = `${pair.realized_date} ${pair.code} ${pair.name}`;
    return { id: dot.id, x: dot.minute, y: dot[state.over], profit: dot.profit, action: pickGroup(`dot:${dot.id}`, label, [dot.id]), on: isGroup(`dot:${dot.id}`),
      tips: [`${label}　${pair.direction === "空" ? "空單" : "多單"}`, `${clockText(dot.minute)} 進場　抱 ${minutesText(pair.hold_period)}`, `大盤 ${signed(dot.market)}　產業 ${signed(dot.industry)}　個股 ${signed(dot.stock)}`, wordsOf(dot.profit)] };
  });
  const both = shownSides.length > 1, over = segmentsHtml("over", moves.map(({ key, label }) => [key, label]), state.over), listed = state.allKinds ? kinds : kinds.slice(0, SHOWN);
  return `${panelHtml(`${headHtml(names.length ? "只看這種盤" : "點下面任何一種盤，整頁只看那種", `<span class="account-group-links">${names.length ? linkHtml("看全部", "boardNone") : ""}${segmentsHtml("when", WHEN, state.when)}</span>`)}
      ${names.length ? `<div class="account-plan-parts">${names.map(({ key, value, label }) => `<button type="button" class="account-chip is-on" ${choiceOf(key, value)}>${label} ✕</button>`).join("")}</div>` : ""}`)}
    <div class="account-row${shownSides.length > 1 ? "" : " is-single"}">${shownSides.map((side) => sidePanel(side, moves)).join("")}</div>
    <div class="account-row ${both ? "is-single" : "is-boards"}">
      ${panelHtml(`${headHtml("最常進的盤", `${bare ? `${bare} 筆沒有產業指數，不在內` : ""}${both ? LONG_SHORT : WON_LOST}`)}${both ? sidesHtml("kind", listed, moves, asked) : rowsHtml("kind", listed, asked, moves, true)}${kinds.length > SHOWN ? `<div class="account-finding-more">${linkHtml(state.allKinds ? "只看前面的" : `全部 ${kinds.length} 種`, "allKinds")}</div>` : ""}`)}
      ${panelHtml(`${headHtml(`每一筆：幾點進場、${move.label}漲跌多少`, `<span class="account-group-links">${WON_LOST}${over}</span>`)}${timeScatterHtml(points, { width: room, height: 330 })}`)}
    </div>
    ${panelHtml(`${headHtml(`${shape.label}當天後來怎麼走（收盤後才知道）`, `<span class="account-group-links">${both ? LONG_SHORT : WON_LOST}${over}</span>`)}${both ? sidesHtml(`${shape.key}${SHAPE}`, shape.values, moves, asked) : rowsHtml(`${shape.key}${SHAPE}`, shape.values, asked, moves)}`)}
    <div class="account-row is-traits">${moves.map(({ key, label, values }) => panelHtml(`${headHtml(`${label}漲跌`, WON_LOST)}${rowsHtml(key, values, asked, moves)}`)).join("")}
      ${panelHtml(`${headHtml("進場時間", WON_LOST)}${rowsHtml("time", times, asked, moves)}`)}</div>
    ${gridPanel(data)}
    ${unknown ? noteHtml(`缺大盤或昨收：${unknown} 筆　→　按下面「補齊走勢」`) : ""}
    ${groupTradesHtml(pairs, names.length ? "這種盤做過的交易" : "全部的交易", review, width)}`;
}

const signed = (value) => (value === null ? MISSING : `${value > 0 ? "漲" : value < 0 ? "跌" : ""} ${percentText(Math.abs(value), 2)}`);

/** Choosing a value of a trait; once more lets go of it. */
function choose(key, value) {
  const { [key]: held, ...rest } = state.board;
  Object.assign(state, { board: held === value ? rest : { ...rest, [key]: value }, rowGroup: "" });
}

export const boardActions = {
  when(value) { Object.assign(state, { when: value, rowGroup: "" }); },
  over(value) { state.over = value; },
  allKinds() { state.allKinds = !state.allKinds; },
  board(value) { const [key, chosen] = value.split("|"); choose(key, chosen); },
  boardCell(value) {
    const [time, key, chosen] = value.split("|"), same = state.board.time === time && state.board[key] === chosen;
    const { time: _time, [key]: _held, ...rest } = state.board;
    Object.assign(state, { board: same ? rest : { ...rest, time, [key]: chosen }, rowGroup: "" });
  },
  /** One side of such a day: the page counts that side from then on. */
  boardSide(value) { const [trait, chosen, side] = value.split("|"); Object.assign(state, { scope: side, board: { ...state.board, [trait]: chosen }, rowGroup: "" }); },
  boardNone() { Object.assign(state, { board: {}, rowGroup: "" }); },
};
