// A day's price minute by minute behind a trade's 走勢 (features/account/pair_story.js).
//
// Today's comes from Market Runtime's live view of the stock, followed while a card shows it: a day still running is
// not stored yet, and the broker would answer with the part of it that has passed. A day that is over is what the App
// stored of it, then its K bars (/api/history/day-path answers from either); one neither has is asked of the broker.
//
// Only an answer about a day that is over is kept. Today's path, a read that failed and one the broker's quota refused
// last as long as a card shows them: releaseUnshownDayPaths(), after each draw of the page, drops the ones it did not
// ask for, and a new Taipei day reads them again.
import { apiGetOk } from "../../core/api.js";
import { withReason } from "../../core/user_action.js";
import { selectRealtimeView, subscribeRealtimeView } from "../../market_data/realtime.js";
import { taipeiDateKey } from "../../market_data/taipei_time.js";
import { runtimeDayPath } from "../history/market_session.js";
import { downloadOlderBars } from "../realtime/technical_history_api.js";
import { accountHooks } from "./account_state.js";
import { REPLAY_MINUTES, replayMinuteOf } from "./pair_replay_model.js";

const QUOTA_NOTE = "今天的永豐歷史資料額度已用完，這天的走勢明天再補";
const FAILED_NOTE = "這天的走勢讀取失敗";
// "date code" -> { state, points, prevClose, closed, note, kept, readOn, stop }. `kept`: never read again; `readOn`: the
// Taipei day it was asked for on; `stop()`: ends the view or the download behind it.
const paths = new Map();
// What the page asked for since the last releaseUnshownDayPaths().
const shown = new Set();

const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const readStored = (date, code, signal) => apiGetOk(`/api/history/day-path?${new URLSearchParams({ date, code })}`, { signal });

// ---- today

const samePoints = (a, b) => a.length === b.length && a.every((point, index) => point.time === b[index].time && point.price === b[index].price);

/** Follows Market Runtime's view of the running day; the page is drawn when a minute ended, not with every trade. */
function followToday(entry, date, code) {
  const spec = { market: "STK", code, trading_date: date, session: "DAY", channels: ["summary", "trend"] };
  let frame = 0;
  const read = () => {
    frame = 0;
    const day = selectRealtimeView(spec, ({ summary, trend }) => runtimeDayPath({ summary, trend: (trend || []).filter((point) => !point.forming) }));
    if (!day || (entry.state === "ready" && day.prevClose === entry.prevClose && samePoints(day.points, entry.points))) return;
    // The day has its close once its last minute, the closing auction's, ended.
    const closed = replayMinuteOf(day.points.at(-1)?.time) >= REPLAY_MINUTES - 1;
    Object.assign(entry, { state: "ready", points: day.points, prevClose: day.prevClose, closed, note: "" });
    accountHooks.redraw();
  };
  const release = subscribeRealtimeView(spec, (event) => {
    if (event?.type === "error") {
      // The view store binds the view again itself; its next snapshot is read as any other.
      console.warn(`[account day path: following ${code} on ${date}] failed`, event.error || event);
      Object.assign(entry, { state: "failed", note: withReason(FAILED_NOTE, event.error) });
      accountHooks.redraw();
      return;
    }
    if (!frame) frame = requestAnimationFrame(read);
  }, { stateDelivery: "snapshot-only" });
  entry.stop = () => { cancelAnimationFrame(frame); release(); };
}

// ---- a day that is over

// Two cards may show the same stock on two days: its downloads take turns, each first looking at what the last brought.
const turns = new Map();   // code -> the last queued read
function inTurn(code, read) {
  const turn = (turns.get(code) || Promise.resolve()).then(read);
  turns.set(code, turn.catch(() => {}));   // not an error: readOver() records this read's failure; the next one still runs
  return turn;
}

/** The day from the broker, read back from the store: { day } or why there is none, { note, state }. */
async function download(date, code, signal) {
  const held = await readStored(date, code, signal);
  if (held.points.length) return { day: held };
  // The ledger's day trades are 台股 stocks.
  const { state, reason } = await downloadOlderBars({ code, market: "STK", before: nextDay(date), date }, { signal });
  if (state === "QUOTA_FULL") return { state: "ready", note: QUOTA_NOTE };
  if (state === "FAILED") return { state: "failed", note: withReason(FAILED_NOTE, reason) };
  return { day: await readStored(date, code, signal) };
}

async function readOver(entry, date, code) {
  const reading = new AbortController(), { signal } = reading;
  entry.stop = () => reading.abort();
  try {
    let day = await readStored(date, code, signal), missing = null;
    if (!day.points.length) ({ day = null, ...missing } = await inTurn(code, () => download(date, code, signal)));
    if (signal.aborted) return;
    if (day) Object.assign(entry, { state: "ready", points: day.points, prevClose: day.prev_close, closed: true, kept: true });
    else Object.assign(entry, missing);
  } catch (error) {
    if (signal.aborted) return;   // not an error: no card shows the day any more, and its request was dropped
    console.error(`[account day path] ${date} ${code} failed`, error);
    Object.assign(entry, { state: "failed", note: withReason(FAILED_NOTE, error) });
  }
  accountHooks.redraw();
}

// ---- what the page asks

function drop(key, entry) {
  paths.delete(key);
  entry.stop();
}

/** The day's path of `code`: { state: "loading" | "ready" | "failed", points: [{time, price}], prevClose, closed, note };
 * `closed`: its last point is the day's close, not just the newest minute of a day still running. */
export function dayPath(date, code) {
  const key = `${date} ${code}`, today = taipeiDateKey(Date.now());
  shown.add(key);
  let entry = paths.get(key);
  if (entry && !entry.kept && entry.readOn !== today) {
    drop(key, entry);
    entry = null;
  }
  if (!entry) {
    entry = { state: "loading", points: [], prevClose: null, closed: false, note: "", kept: false, readOn: today, stop: () => {} };
    paths.set(key, entry);
    if (date === today) followToday(entry, date, code);
    else void readOver(entry, date, code);
  }
  return entry;
}

/** The page was drawn (or left): what is not kept and was not asked for since the last call is let go. */
export function releaseUnshownDayPaths() {
  for (const [key, entry] of paths) if (!entry.kept && !shown.has(key)) drop(key, entry);
  shown.clear();
}
