// history_api's page of 技術分析's earlier days, and a product's earlier bars from its market's broker: the live and the
// replay service, and 帳務's 走勢 cards, ask the same way.
import { apiGetOk, apiJsonPost } from "../../core/api.js";
import { failureReason } from "../../core/user_action.js";

const MINUTE_PAGE_DAYS = 5;
const DAY_PAGE_BARS = 260;
const DOWNLOAD_POLL_MS = 1000;
/** How a followed download ends (downloadOlderBars). */
const OUTCOMES = new Set(["DONE", "END", "QUOTA_FULL"]);

export function loadTechnicalHistory({ code, market, session, resolution, before, limit = null }) {
  const count = limit ?? (resolution === "minute" ? MINUTE_PAGE_DAYS : DAY_PAGE_BARS);
  const query = new URLSearchParams({ code, market, session, resolution, before, limit: String(count) });
  return apiGetOk(`/api/history/kline?${query.toString()}`);
}

/** Waits `ms`, or until `signal` aborts. */
function pause(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** One request, followed until its download is no longer running; null once `signal` aborts. */
async function runDownload({ code, market, before }, signal) {
  let answer = await apiJsonPost("/api/history/kline/older", { code, market, before }, { signal });
  while (answer?.state === "RUNNING") {
    await pause(DOWNLOAD_POLL_MS, signal);
    if (signal?.aborted) return null;
    answer = await apiGetOk(`/api/history/kline/older?${new URLSearchParams({ code, market })}`, { signal });
  }
  return answer;
}

/**
 * Asks the broker of the product's market for its bars before `before` and follows the download to its end:
 * { state: "DONE" | "END" | "QUOTA_FULL" | "FAILED" | "CANCELLED", startDate, reason }. `reason`: why it FAILED. `date`: the day wanted, when it is one
 * day. `signal` stops following (CANCELLED); the download itself runs on at the broker's side. A failure is recorded
 * here, once.
 *
 * The provider runs one download per product and joins a request to the one running, so what ends may be another
 * request's: one of other days, or one that needed no download (IDLE). That one is over, and this asks for its own.
 */
export async function downloadOlderBars({ code, market, before, date = "" }, { signal = null } = {}) {
  const others = (answer) => answer?.state === "IDLE"
    || (answer?.state === "DONE" && Boolean(date && answer.end_date) && !(answer.start_date <= date && date <= answer.end_date));
  try {
    let answer = await runDownload({ code, market, before }, signal);
    if (others(answer)) answer = await runDownload({ code, market, before }, signal);
    if (signal?.aborted) return { state: "CANCELLED", startDate: "" };
    if (!OUTCOMES.has(answer?.state) || others(answer)) throw new Error(String(answer?.error || `the download answered ${answer?.state}`));
    return { state: answer.state, startDate: answer.start_date || "" };
  } catch (error) {
    // not an error: the caller stopped following, and the request it was waiting for ended with it.
    if (signal?.aborted) return { state: "CANCELLED", startDate: "" };
    console.error(`[older bars: downloading ${market} ${code} before ${before}] failed`, error);
    return { state: "FAILED", startDate: "", reason: failureReason(error) };
  }
}
