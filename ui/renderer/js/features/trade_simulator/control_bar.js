// The replay's control bar: 換一天, play / pause, speed, the time, what was not recorded, 結束. Only forward, and never
// which day it is. Orders, holdings and everything else are 即時報價's own components.
import { morphInto } from "../../core/dom_morph.js";
import { clockOf, minuteClock } from "./engine/units.js";

const SPEEDS = [1, 2, 5, 10, 30, 60];
const ICONS = { play: '<path d="M8 6l9 6-9 6z"/>', pause: '<path d="M7 6h3.5v12H7zM13.5 6H17v12h-3.5z"/>' };
const icon = (name, label) => `<span class="simulator-play"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>${label}</span>`;

/** `control(act, value)` moves the engine; `onSwitch()` asks for another day. */
export function mountControlBar(host, { control, onSwitch }) {
  let clock = null;
  const draw = () => {
    const { now, open, close, playing, speed, ended, traded, missing } = clock, done = Math.max(0, Math.min(100, ((now / 60000 - open) / (close - open)) * 100));
    morphInto(host, `<div class="replay-bar simulator-time">
      <button class="settings-row-btn" type="button" data-act="switch">換一天</button>
      <div class="replay-bar-transport"><button class="is-play" type="button" data-act="${playing ? "pause" : "play"}"${ended ? " disabled" : ""}>${playing ? icon("pause", "暫停") : icon("play", "播放")}</button></div>
      <output class="replay-bar-now">${clockOf(now)}</output>
      <div class="replay-bar-track simulator-track"><span>${minuteClock(open)}</span><div class="simulator-rail"><i style="width: ${done.toFixed(2)}%"></i></div><span>${minuteClock(close)}</span></div>
      <div class="replay-bar-speed">${SPEEDS.map((value) => `<button type="button" data-speed="${value}"${value === speed ? ' class="is-active"' : ""}>${value}x</button>`).join("")}</div>
      <span class="simulator-missing">${missing.length ? `<span>這天沒有</span>${missing.map((name) => `<span class="settings-badge">${name}</span>`).join("")}` : ""}</span>
      <div${traded ? "" : " hidden"}><button class="settings-row-btn" type="button" data-act="finish">結束看結果</button></div>
    </div>`);
  };
  const act = (name) => { if (name === "switch") onSwitch(); else control(name); };
  const onClick = (event) => {
    const button = event.target.closest("button");
    if (button?.dataset.act) act(button.dataset.act); else if (button?.dataset.speed) control("speed", Number(button.dataset.speed));
  };
  // The space bar plays and pauses, except where it types or presses something.
  const onKey = (event) => {
    if (event.code !== "Space" || !clock || clock.ended || event.target.closest?.("input, textarea, select, button, [contenteditable]")) return;
    event.preventDefault(); act(clock.playing ? "pause" : "play");
  };
  host.addEventListener("click", onClick); document.addEventListener("keydown", onKey);
  let frame = 0;
  return {
    update(next) { clock = next; frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); },
    destroy() { cancelAnimationFrame(frame); host.removeEventListener("click", onClick); document.removeEventListener("keydown", onKey); host.replaceChildren(); },
  };
}
