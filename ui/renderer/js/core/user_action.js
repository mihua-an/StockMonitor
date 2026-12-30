import { describeError } from "./console_text.js";

const flights = new WeakMap();

const MAX_REASON = 160;

// Why something failed, in one short line for the user: an error, or the `error` text of an answered failure. The whole
// error (name, stack, cause) is in the error log.
export function failureReason(error) {
  const text = String(error?.message ?? error ?? "").replace(/\s+/g, " ").trim();
  if (error?.name === "TimeoutError" || /^(request|signal) timed out$/i.test(text)) return "逾時沒有回應";
  if (/^failed to fetch$/i.test(text)) return "連不上服務";
  if (!text) return String(error?.name || "").trim() || "沒有回報原因";
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}…` : text;
}

/** A failure message with why it failed after it. */
export function withReason(message, error) { return `${message}（原因：${failureReason(error)}）`; }

// What the user is told of a failure, which is recorded here: the error's own user message (it says why itself), else
// `fallback` with the reason.
export function userFacingMessage(error, fallback = "操作失敗，請稍後再試", { context = "UI action", logger = console } = {}) {
  try { logger?.error?.(`[${context}] ${describeError(error)}`, error); } catch (_error) { /* not an error: the logger itself failed; nothing further can record it */ }
  const explicit = String(error?.userMessage || "").trim();
  return explicit || withReason(fallback, error);
}

// One run of `action` per key at a time (a button, a component): a call while one is out returns that run instead of
// starting another. It only dedupes and never touches the key: whoever owns a button decides its `disabled` from its
// own state, with inFlight(key) for "a run is out", and redraws it when the returned promise settles (the key is
// already released then).
export function runSingleFlight(key, action) {
  if (!key) return Promise.resolve().then(action);
  const existing = flights.get(key);
  if (existing) return existing;
  const flight = Promise.resolve()
    .then(action)
    .finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
  flights.set(key, flight);
  return flight;
}

/** Whether a runSingleFlight run of `key` is out. */
export function inFlight(key) {
  return Boolean(key) && flights.has(key);
}
