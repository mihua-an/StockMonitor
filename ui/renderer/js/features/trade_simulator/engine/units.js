// The recorded day's units: prices in 1/10000, times in ms from 00:00 of the day.
export const SCALE = 10000;
const pad = (n) => String(n).padStart(2, "0");
export const money = (price) => (price === null || price === undefined ? null : price / SCALE);
export const clockOf = (ms) => `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}`;
export const minuteClock = (minute) => `${pad(Math.floor(minute / 60) % 24)}:${pad(((minute % 60) + 60) % 60)}`;
/** How often, at most, the rolling windows, bars and flows are worked out again for the pages. */
export const ANALYSIS_MS = 250;
