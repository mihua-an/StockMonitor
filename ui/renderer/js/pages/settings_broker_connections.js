// 設定 → 券商帳號 → 永豐行情連線 (config/broker_connection_settings.py, user 10-19): how many broker logins the App may
// use for market data and how many subscriptions each takes. One settings_api domain, `broker_connections`, active on
// save; the Shioaji provider reads it on its subscription loop (more room at once, less than what is in use by
// logging in again). Saved with expected_revision, so a second window's change is a conflict, never overwritten.
// The choices (defaults, ranges, the limits listed) are the domain's own, served with it (`choices`).
// The usage line is the provider's own report (GET /api/shioaji/status: subscription_connections).

import { apiGet } from "../core/api.js";
import { $ } from "../core/utility.js";
import { createVersionedSection } from "../core/settings_write.js";

const section = createVersionedSection({
  path: "/api/config/broker_connections", name: "broker connections", button: "brokerConnectionsSaveBtn", message: "brokerConnectionsMessage",
  savedText: "已儲存並生效：增加的連線與訂閱數立即可用；比使用中少時會重新登入重新分配",
  values: () => ({ shioaji: draft() }),
  problem() {
    if (choices()) return "";
    section.recordFailure("reading", "GET /api/config/broker_connections", "the response holds no choices");
    return "讀取失敗：設定服務沒有提供可選的值";
  },
  render,
  update: updateSave,
  loaded: loadUsage,
});

function choices() {
  const answered = section.config?.choices, shioaji = answered?.shioaji;
  return shioaji?.connections && shioaji?.per_connection_limit ? answered : null;
}

// The saved values, or the domain's defaults while nothing was saved.
function saved() {
  const entry = section.config?.latest?.values?.shioaji || choices()?.defaults?.shioaji || {};
  return { connections: Number(entry.connections), per_connection_limit: Number(entry.per_connection_limit) };
}

function fillSelect(select, values, current, label = String) {
  if (!select) return;
  const options = [...new Set([...values, current].filter(Number.isFinite))].sort((a, b) => a - b);
  const want = options.map(String).join(",");
  if (select.dataset.options !== want) {
    select.replaceChildren(...options.map((value) => new Option(label(value), String(value))));
    select.dataset.options = want;
  }
  select.value = String(current);
  select.disabled = !options.length;
}

function draft() {
  return { connections: Number($("brokerConnectionsMax")?.value), per_connection_limit: Number($("brokerConnectionsLimit")?.value) };
}

// 儲存's one writer: usable only with the domain's choices, while nothing is being saved, and when the draft differs
// from what is saved.
function updateSave() {
  const s = saved(), d = draft();
  const button = $("brokerConnectionsSaveBtn");
  if (!button) return;
  const dirty = s.connections !== d.connections || s.per_connection_limit !== d.per_connection_limit;
  button.disabled = !choices() || section.saving || !dirty;
}

function render() {
  const range = choices()?.shioaji;
  const s = saved();
  const connections = range ? Array.from({ length: range.connections.max - range.connections.min + 1 }, (_, i) => range.connections.min + i) : [];
  fillSelect($("brokerConnectionsMax"), connections, range ? s.connections : NaN, (value) => `${value} 條`);
  fillSelect($("brokerConnectionsLimit"), range?.per_connection_limit.options || [], range ? s.per_connection_limit : NaN);
  updateSave();
}

// What the provider reports. A status that could not be read is said as such -- never as "not connected", which is
// a broker state only a successful report can give.
export function usageText(status) {
  if (!status || status.ok === false || typeof status.shioaji_connected !== "boolean") return "讀不到永豐連線狀態";
  if (!status.shioaji_connected) return "永豐尚未連線";
  const open = Array.isArray(status.subscription_connections?.open) ? status.subscription_connections.open : [];
  if (!open.length) return "";
  const rows = open.map((row) => `第 ${row.connection} 條 ${row.streams}／${row.room}`).join("、");
  return `${open.length} 條・${status.active_subscription_count} 個（${rows}）`;
}

async function loadUsage(shown) {
  let status = null;
  try {
    status = await apiGet("/api/shioaji/status");
  } catch (error) {
    section.recordFailure("reading", "GET /api/shioaji/status", error);
  }
  if (!shown()) return;
  if (status?.ok === false) section.recordFailure("reading", "GET /api/shioaji/status", status.error ?? status);
  const node = $("brokerConnectionsUsage");
  if (node) node.textContent = usageText(status);
}

export function initBrokerConnectionSettings() {
  $("brokerConnectionsMax")?.addEventListener("change", updateSave);
  $("brokerConnectionsLimit")?.addEventListener("change", updateSave);
  section.open();
}

export function disposeBrokerConnectionSettings() {
  section.close();
}
