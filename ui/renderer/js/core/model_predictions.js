// Model predictions ride a symbol's signals as `model_predictions`, keyed "<minutes>m_<up|down>" (Rust B writes them;
// the live page and the replay read them the same way). Only an OK entry carries a number; any other status shows
// "--" with its reason; DISABLED -- a horizon the current config no longer enables -- is not shown at all; TEST_ONLY
// is marked. Returns { metrics: { up5m: 0.61, ... }, notes: { up5m: { status, reason, testOnly, asof, model } } }.

// What the models learned is how likely a price is to swing, not which way it goes (user 12-24): "up" is the chance the
// high of the next N minutes reaches the up barrier, "down" the chance the low reaches the down barrier.
export const SWING_NAME = Object.freeze({ up: "向上波動", down: "向下波動" });

/** A prediction slot's name, "<minutes>m_<up|down>" -> "N 分向上波動" / "N 分向下波動": the only place the App writes one.
 * A key of another shape is shown as it is. */
export function slotLabel(key) {
  const match = /^(\d+)m_(up|down)$/.exec(String(key ?? ""));
  return match ? `${match[1]} 分${SWING_NAME[match[2]]}` : String(key ?? "");
}

export function modelPredictionMetrics(signals) {
  const entries = signals && typeof signals.model_predictions === "object" && signals.model_predictions
    ? signals.model_predictions : {};
  const metrics = {};
  const notes = {};
  for (const [key, entry] of Object.entries(entries)) {
    const match = /^(\d+)m_(up|down)$/.exec(key);
    if (!match || !entry || typeof entry !== "object" || entry.status === "DISABLED") continue;
    const field = `${match[2]}${match[1]}m`;
    const ok = entry.status === "OK" && entry.probability !== null && Number.isFinite(Number(entry.probability));
    metrics[field] = ok ? Number(entry.probability) : null;
    notes[field] = {
      status: String(entry.status || ""),
      reason: entry.reason ?? null,
      testOnly: entry.test_only === true,
      asof: entry.asof ?? null,
      model: entry.model_id ? `${entry.model_id}@${entry.model_version ?? "?"}` : null,
    };
  }
  return { metrics, notes };
}
