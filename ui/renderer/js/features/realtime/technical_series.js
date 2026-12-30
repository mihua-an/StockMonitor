// 技術分析's candles, as data. Today's come from Market Runtime as they are (the minute trend, Rust B's fixed K, the
// date's daily bar in `day.daily_bar`: a US day's is its regular session's); the earlier local days come from history_api with the N-minute bars Rust B folded for each
// (native/analysis_runtime/src/kbar_store.rs: cut on that day's own sessions, a US half day's included), or as daily
// bars. No N-minute bar is made here: only the weekly and monthly candles are folded from the daily bars.
import { numberOrNull as finite } from "../../core/numbers.js";

export const TECHNICAL_TIMEFRAMES = Object.freeze([["1", "1分"], ["3", "3分"], ["5", "5分"], ["15", "15分"], ["30", "30分"], ["60", "60分"],
  ["D", "日"], ["W", "週"], ["M", "月"]]);

/** What a timeframe reads from history: minute rows, or daily bars. */
export function timeframeResolution(timeframe) {
  return Number.isFinite(Number(timeframe)) ? "minute" : "day";
}

/** A minute of the day as "HH:MM". */
export function minuteClock(minute) {
  const m = Number(minute);
  return Number.isFinite(m) ? `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` : "--";
}

const monthDay = (date) => date.slice(5).replace("-", "/");
const fullDate = (date) => date.replaceAll("-", "/");

function intradayBar(date, minute, ohlc, volume) {
  return { key: `${date}|${minute}`, label: minuteClock(minute), crosshairLabel: date ? `${monthDay(date)} ${minuteClock(minute)}` : minuteClock(minute),
    minute: Number(minute), ...ohlc, volume };
}

function ohlcOf(raw) {
  const open = finite(raw?.open), high = finite(raw?.high), low = finite(raw?.low), close = finite(raw?.close);
  return [open, high, low, close].some((value) => value == null) ? null : { open, high, low, close };
}

/** Today's candles of one timeframe from a canonical view state. Minutes / bars without a trade are not candles. */
export function technicalBars(state = {}, timeframe = "5", date = "") {
  const key = String(timeframe);
  if (timeframeResolution(key) === "day") {
    const daily = state?.day?.daily_bar;
    const ohlc = ohlcOf(daily);
    return ohlc && date ? [{ trading_date: date, ...ohlc, volume: finite(daily.volume) ?? 0 }] : [];
  }
  const toBar = (raw, minute, volume) => {
    const ohlc = ohlcOf(raw);
    return ohlc ? intradayBar(date, minute, ohlc, finite(volume) ?? 0) : null;
  };
  if (key === "1") {
    return (Array.isArray(state?.trend) ? state.trend : [])
      .filter((point) => !point?.synthetic)
      .map((point) => toBar(point, point?.minute, point?.minute_volume ?? point?.volume))
      .filter(Boolean)
      .sort((a, b) => a.minute - b.minute);
  }
  const rows = state?.day?.fixed_k?.[`k${key}`];
  return (Array.isArray(rows) ? rows : [])
    .map((row) => toBar(row, row?.start_minute, row?.volume))
    .filter(Boolean);
}

/**
 * Daily rows folded into one candle per group (a week, a month), in the order the groups first appear: first open,
 * highest high, lowest low, last close of the rows that traded, and every row's volume. A group where nothing traded
 * is not a candle.
 */
export function foldBars(rows, groupOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = groupOf(row);
    const group = groups.get(key);
    if (group) group.rows.push(row); else groups.set(key, { key, rows: [row] });
  }
  const out = [];
  for (const { key, rows: members } of groups.values()) {
    const traded = members.filter((row) => row.open != null && row.high != null && row.low != null && row.close != null);
    if (!traded.length) continue;
    out.push({ key, first: traded[0], open: traded[0].open, close: traded.at(-1).close,
      high: Math.max(...traded.map((row) => row.high)), low: Math.min(...traded.map((row) => row.low)),
      volume: members.reduce((sum, row) => sum + (Number(row.volume) || 0), 0) });
  }
  return out;
}

/** One history day's bars of an N-minute timeframe (`day.frames[minutes]`: [start minute, open, high, low, close,
 * volume], as Rust B folded them) as candles. A day aged past a timeframe no longer holds it (a day kept at 5 minutes
 * has no 1- or 3-minute bars); a bar of odd lots only (no price) is not a candle, as in today's. */
export function historyDayBars(day, minutes) {
  const rows = day.frames?.[String(minutes)];
  return (Array.isArray(rows) ? rows : []).flatMap(([minute, open, high, low, close, volume]) => {
    const ohlc = ohlcOf({ open, high, low, close });
    return ohlc ? [intradayBar(day.trading_date, minute, ohlc, finite(volume) ?? 0)] : [];
  });
}

function mondayOf(date) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

/** Daily bars ({trading_date, open, high, low, close, volume}, oldest first) as candles of D, W or M. */
export function periodBars(daily, timeframe) {
  if (timeframe === "D") {
    return daily.map((row) => ({ key: row.trading_date, label: monthDay(row.trading_date), crosshairLabel: fullDate(row.trading_date),
      open: row.open, high: row.high, low: row.low, close: row.close, volume: Number(row.volume) || 0 }));
  }
  const weekly = timeframe === "W";
  return foldBars(daily, (row) => (weekly ? mondayOf(row.trading_date) : row.trading_date.slice(0, 7))).map((bar) => ({
    key: bar.key, label: weekly ? monthDay(bar.first.trading_date) : fullDate(bar.key),
    crosshairLabel: weekly ? `${fullDate(bar.first.trading_date)} 當週` : fullDate(bar.key),
    open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
  }));
}

/** A day's first candle in a chart of several days: the axis shows its date and a line separates the days. */
export function markDayStart(bar, date) {
  return bar ? { ...bar, dayStart: true, dayLabel: monthDay(date) } : bar;
}
