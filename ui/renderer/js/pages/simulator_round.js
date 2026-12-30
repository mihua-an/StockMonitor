// A round in the simulator's frame: 即時報價 itself over the control bar while the day runs, then what it came to.
import { loadStateHtml } from "../core/load_state_view.js";
import { readJsonPreference, readPreference, removePreference, writePreference } from "../core/preferences.js";
import { mountControlBar } from "../features/trade_simulator/control_bar.js";
import { renderResult } from "../features/trade_simulator/result_view.js";

// The US stocks looked at first, when no other is chosen: 台股's own, then the largest of its field.
const US_FIRST = ["US.TSM", "US.NVDA", "US.MU", "US.ASX"];

/** What was chosen in the App may not have been recorded that day: a US stock gives way to one with an order book, a
 * picked 產業指數 to none. */
function settleChoices({ us, indexes }) {
  const key = "moomooSelectedCodeV1:live", booked = us.filter((item) => item.book).map((item) => item.code), chosen = readPreference(key);
  if (!booked.includes(chosen)) writePreference(key, US_FIRST.find((code) => booked.includes(code)) || booked[0] || us[0]?.code || "");
  if (!indexes.includes(readJsonPreference("realtimeIndustryIndex")?.index?.code)) removePreference("realtimeIndustryIndex");
}

export async function openPractice({ client, onPause, another, again }) {
  const container = document.getElementById("pageContainer"), controls = document.querySelector('[data-role="simulator-controls"]');
  container.innerHTML = `<div class="simulator-notice">${loadStateHtml("loading")}</div>`;
  const ready = await new Promise((resolve) => {
    client.on.ready = resolve;
    client.on.failed = ({ error }) => {
      container.innerHTML = `<div class="simulator-notice">${loadStateHtml("failed", error)}<button class="btn is-compact" type="button">換一天</button></div>`;
      container.querySelector("button").addEventListener("click", another);
    };
  });
  settleChoices(ready);
  // Imported now: the page's stores read the choices as they load.
  const [, { installDockScreenSwitcher }, { startRealtimeStream }, { disposeRealtimePage, initRealtimePage, resizeRealtimePage }] = await Promise.all([
    import("../dashboard_components.js"), import("../features/layouts/dock_screen_switcher.js"), import("../market_data/realtime.js"), import("./realtime.js")]);
  const control = (act, value) => { client.ask("control", { act, value }).catch((error) => console.error(`[trade simulator] ${act} failed`, error)); };
  let clock = ready;
  const bar = mountControlBar(controls, { control,
    // A day something was ordered on is ended first: its result, then another.
    onSwitch: () => (clock.traded && !clock.ended ? control("finish") : another()) });
  controls.parentElement.hidden = false;
  installDockScreenSwitcher(document.querySelector('[data-role="dock-screens"]'));
  container.innerHTML = await (await fetch("./pages/realtime.html")).text();
  startRealtimeStream();
  await initRealtimePage();
  const onResize = () => resizeRealtimePage();
  addEventListener("resize", onResize);
  onPause(() => { if (clock.playing) control("pause"); });

  let shown = false;
  const showResult = async () => {
    shown = true;
    bar.destroy(); removeEventListener("resize", onResize); disposeRealtimePage();
    document.body.dataset.activePage = "ended";
    renderResult(container, await client.ask("result"), { byRule: (code, rule) => client.ask("by-rule", { code, ...rule }), again, another });
  };
  const follow = (next) => {
    clock = next;
    // Without an order there is nothing to show: the page stays as it was at the close.
    if (next.ended && next.traded) { if (!shown) showResult().catch((error) => console.error("[trade simulator] the result could not be shown", error)); } else bar.update(next);
  };
  client.on.clock = follow;
  follow(ready);
}
