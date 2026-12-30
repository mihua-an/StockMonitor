// The simulator's frame (docs/system-architecture/12_trade_simulator.md): the App's 即時報價 on a recorded day. The page
// that holds it (simulator_host.js, detached_view.js) sends one start message; everything else goes through the practice
// engine, and the App's own modules are imported only once the engine stands where the App does.
import "./js/core/console_relay.js";
import { joinRound, startEngine } from "./js/features/trade_simulator/engine_client.js";
import { installSimulatedBrowser } from "./js/features/trade_simulator/simulated_browser.js";

const start = await new Promise((resolve) => {
  addEventListener("message", function received(event) {
    if (event.source !== parent || event.data?.kind !== "simulator.start") return;
    removeEventListener("message", received);
    resolve(event);
  });
  parent.postMessage({ kind: "simulator.ready" }, "*");
});
const { round, colors, detachedWindows, descriptor } = start.data, [host, enginePort] = start.ports;
const told = { colors: new Set(), pause: new Set() };

function showColors(values) {
  for (const [name, key] of [["up", "priceUpColor"], ["down", "priceDownColor"], ["flat", "priceFlatColor"]]) if (values?.[key]) document.documentElement.style.setProperty(`--price-${name}-color`, values[key]);
}
showColors(colors);
host.onmessage = ({ data }) => {
  if (data.kind === "colors") showColors(data.colors);
  for (const listener of told[data.kind]) listener(data.colors);
};
const listen = (kind) => (listener) => { told[kind].add(listener); return () => told[kind].delete(listener); };

const client = descriptor ? joinRound(round) : startEngine(round, enginePort);
installSimulatedBrowser({ client, detachedWindows, colors, onColors: listen("colors"), descriptor: descriptor && { ...descriptor, contextMode: "live" },
  openWindow: (wanted) => host.postMessage({ kind: "open-window", descriptor: { ...wanted, contextMode: "simulator", contextId: round } }) });

if (descriptor) {
  client.on.gone = () => host.postMessage({ kind: "closed" });
  document.body.className = "detached-component-page";
  const root = document.createElement("main");
  Object.assign(root, { id: "detachedComponentHost", className: "detached-component-host" });
  root.dataset.componentSlot = "detached";
  document.body.replaceChildren(root);
  await import("./detached_view.js");
} else {
  const { openPractice } = await import("./js/pages/simulator_round.js");
  await openPractice({ client, onPause: listen("pause"), another: () => host.postMessage({ kind: "another" }), again: () => host.postMessage({ kind: "again" }) });
}
