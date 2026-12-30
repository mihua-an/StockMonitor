"use strict";

// How long each part of a desktop start may take. Health enforces them (health/services/market_runtime_host.js) and
// Electron waits for them (ui/main/health_bootstrap.js, ui/main/controller_client.js createStartupOutcomes): one
// set of numbers, so a start Health still lets run is never declared failed by the UI first.

// Market Runtime (A) listens at once and, while it scans and replays its WAL, answers `health` as "recovering" with
// its progress; its host follows that progress instead of one fixed timeout. A replay has no total limit: after a
// checkpoint change it replays the whole WAL (12-17: 515M events, ~1.7 h), and only one that stops advancing fails.
const MARKET_RUNTIME_FIRST_ANSWER_MS = 30000;          // until the port answers at all
const MARKET_RUNTIME_SCAN_LIMIT_MS = 5 * 60 * 1000;    // the WAL scan reports no per-event progress
const MARKET_RUNTIME_RECOVERY_STALL_MS = 60000;        // replaying without advancing this long is a hang
// The longest A's start can go without reporting progress before its host decides either way: its first answer, the
// scan, then a replay's first advance. Every progress Health reports (`progress_at`) restarts the waits below.
const MARKET_RUNTIME_START_MAX_MS = MARKET_RUNTIME_FIRST_ANSWER_MS + MARKET_RUNTIME_SCAN_LIMIT_MS + MARKET_RUNTIME_RECOVERY_STALL_MS;

// What a start-all runs besides A (Rust B, the provider daemons with their own retry windows, the APIs).
const SERVICES_BESIDES_MARKET_RUNTIME_MS = 15 * 60 * 1000;
// Bounds the whole start-all of an attached Health without progress reported meanwhile.
const START_ALL_TIMEOUT_MS = MARKET_RUNTIME_START_MAX_MS + SERVICES_BESIDES_MARKET_RUNTIME_MS;

module.exports = {
  MARKET_RUNTIME_FIRST_ANSWER_MS,
  MARKET_RUNTIME_SCAN_LIMIT_MS,
  MARKET_RUNTIME_RECOVERY_STALL_MS,
  MARKET_RUNTIME_START_MAX_MS,
  START_ALL_TIMEOUT_MS,
};
