// Puts the simulator's frame into a page and starts it: 交易模擬's own page (simulator_host.js) and a K-bar or event window
// opened from a round (detached_view.js). The frame reaches nothing by itself; what it is given is this start message and
// the ports in it.
const PAGE = "./simulator_frame.html";

const colorsNow = () => { const style = getComputedStyle(document.documentElement); return { priceUpColor: style.getPropertyValue("--price-up-color").trim(), priceDownColor: style.getPropertyValue("--price-down-color").trim(), priceFlatColor: style.getPropertyValue("--price-flat-color").trim() }; };

/** `round`: the round's id; `descriptor`: what a detached window shows, null for the round itself; `enginePort`: the
 * port its engine asks for the day through. `on(message)` gets what the frame says. Answers { pause, close }. */
export function openSimulatorFrame(root, { round, descriptor = null, enginePort = null, on }) {
  const frame = document.createElement("iframe"), { port1: port, port2 } = new MessageChannel();
  frame.className = "simulator-window"; frame.setAttribute("aria-label", "交易模擬"); frame.src = PAGE;
  const started = (event) => {
    if (event.source !== frame.contentWindow || event.data?.kind !== "simulator.ready") return;
    removeEventListener("message", started);
    frame.contentWindow.postMessage({ kind: "simulator.start", round, descriptor, colors: colorsNow(), detachedWindows: window.desktopAPI?.detachedWindows || {} }, "*", enginePort ? [port2, enginePort] : [port2]);
  };
  addEventListener("message", started);
  port.onmessage = ({ data }) => on(data);
  const colors = window.desktopAPI?.onColorPreferencesChanged?.((values) => port.postMessage({ kind: "colors", colors: values })) || (() => {});
  root.replaceChildren(frame);
  return { pause: () => port.postMessage({ kind: "pause" }), close() { removeEventListener("message", started); colors(); port.close(); frame.remove(); } };
}
