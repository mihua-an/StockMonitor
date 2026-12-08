// 設定: one category at a time, each owned by its own module with init / dispose (and refresh where it reads the
// backend). This page only switches the categories and runs their lifecycles.

import { markPageFrameItems, showPageFrameView } from "../core/page_frame.js";
import { readPreference, writePreference } from "../core/preferences.js";
import { disposeSystemSettings, initSystemSettings } from "./settings_system.js";
import { disposeStorageSettings, initStorageSettings } from "./settings_storage.js";
import { disposeCapitalSettings, initCapitalSettings } from "./settings_capital.js";
import { disposeLargeOrderSettings, initLargeOrderSettings } from "./settings_large_order.js";
import { disposeProviderSdkSettings, initProviderSdkSettings } from "./settings_provider_sdk.js";
import { disposeBrokerConnectionSettings, initBrokerConnectionSettings } from "./settings_broker_connections.js";
import { disposeShioajiCredentialSettings, initShioajiCredentialSettings, refreshShioajiCredentialSettings } from "./settings_shioaji_credentials.js";
import { disposeActualAccountSettings, initActualAccountSettings, refreshActualAccountSettings } from "./settings_actual_account.js";
import { disposeDisplaySettings, initDisplaySettings } from "./settings_display.js";
import { disposeSubscriptionSettings, initSubscriptionSettings, subscriptionSettingsShown } from "./settings_subscriptions.js";

let settingsInitialized = false;

// ---- section navigation: one category at a time; the last one is remembered per viewer.
const SETTINGS_SECTION_KEY = "settingsSection";
const SETTINGS_SECTIONS = ["display", "broker", "subscription", "account", "capital", "largeOrder", "storage", "system"];

function rememberedSection() {
  const value = readPreference(SETTINGS_SECTION_KEY, { context: "settings section" });
  return SETTINGS_SECTIONS.includes(value) ? value : "display";
}

function showSettingsSection(section) {
  const target = SETTINGS_SECTIONS.includes(section) ? section : "display";
  const root = document.querySelector(".settings-page");
  markPageFrameItems(root, (item) => item.dataset.settingsSection === target);
  showPageFrameView(root, "data-settings-panel", target);
  const title = document.getElementById("settingsTitle");
  const label = root.querySelector(`[data-settings-section="${target}"]`)?.textContent || "";
  if (title.textContent !== label) title.textContent = label;
  if (target === "subscription") subscriptionSettingsShown();
  writePreference(SETTINGS_SECTION_KEY, target, { context: "settings section" });
}

export function initSettingsPage() {
  settingsInitialized = true;
  document.querySelectorAll("[data-settings-section]").forEach((item) => {
    item.addEventListener("click", () => showSettingsSection(item.dataset.settingsSection));
  });
  showSettingsSection(rememberedSection());
  initDisplaySettings();
  initShioajiCredentialSettings();
  initActualAccountSettings();
  initSystemSettings();
  initStorageSettings();
  initCapitalSettings();
  initLargeOrderSettings();
  initProviderSdkSettings();
  initBrokerConnectionSettings();
  initSubscriptionSettings();
}

// Each category reports its own read failure where it is shown.
export async function refreshSettingsPage() {
  if (!settingsInitialized) return;
  await Promise.all([refreshShioajiCredentialSettings(), refreshActualAccountSettings()]);
}

export function disposeSettingsPage() {
  disposeSystemSettings();
  disposeStorageSettings();
  disposeCapitalSettings();
  disposeLargeOrderSettings();
  disposeProviderSdkSettings();
  disposeBrokerConnectionSettings();
  disposeShioajiCredentialSettings();
  disposeActualAccountSettings();
  disposeDisplaySettings();
  disposeSubscriptionSettings();
  settingsInitialized = false;
}
