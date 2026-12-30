// Which recorded day comes next: at random among those not opened yet; once all were, they start over.
import { readJsonPreference, writeJsonPreference } from "../../core/preferences.js";

const SEEN = "tradeSimulatorSeen";

/** Opens a day: it is not drawn again until every other one was. */
export function nextDay(days, { random = Math.random, storage = null, current = "" } = {}) {
  const read = () => new Set(readJsonPreference(SEEN, { storage }) || []);
  let seen = read(), left = days.filter((day) => !seen.has(day));
  if (!left.length) { seen = new Set(); left = days.filter((day) => day !== current); if (!left.length) left = days; }
  const day = left[Math.floor(random() * left.length)];
  writeJsonPreference(SEEN, [...seen.add(day)], { storage });
  return day;
}
