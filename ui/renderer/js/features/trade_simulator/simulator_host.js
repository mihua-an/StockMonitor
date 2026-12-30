// 交易模擬 in the App's main window: draws a recorded day, runs it in the simulator's frame, and reads for it what the
// frame may not reach itself -- the day's files, the K bars before the day, the product pages, the practice record. The
// frame asks by name (READS); it cannot name an address, a day or a path.
import { apiGetOk, apiJsonPost, requireOk } from "../../core/api.js";
import { emptyStateHtml, loadStateHtml } from "../../core/load_state_view.js";
import { withRequestTimeout } from "../../core/request_deadline.js";
import { apiUrl } from "../../core/state.js";
import { failureReason } from "../../core/user_action.js";
import { nextDay } from "./day_choice.js";
import { openSimulatorFrame } from "./frame_host.js";

const API = "/api/trade-simulator", FILE_TIMEOUT_MS = 60000;
const KLINE = ["code", "market", "session", "resolution", "before", "limit"];

async function dayFile(day, name) {
  const { signal, cleanup } = withRequestTimeout(undefined, FILE_TIMEOUT_MS);
  try {
    const response = await fetch(apiUrl(`${API}/files/${encodeURIComponent(day)}/${encodeURIComponent(name)}`), { signal });
    if (!response.ok) throw new Error(`${name} HTTP ${response.status}`);
    return await response.arrayBuffer();
  } finally { cleanup(); }
}

const READS = {
  session: (day) => apiGetOk(`${API}/session?${new URLSearchParams({ day })}`),
  file: (day, { name }) => dayFile(day, name),
  kline: (_day, options) => apiGetOk(`/api/history/kline?${new URLSearchParams(KLINE.map((name) => [name, options[name]]))}`),
  "watch-pages": async () => requireOk(await window.desktopAPI.loadWatchPagesLocal(), "the product pages"),
  rounds: () => apiGetOk(`${API}/rounds`),
  "keep-round": async (_day, { round }) => requireOk(await apiJsonPost(`${API}/rounds`, round), "keeping the round"),
};

function answerEngine(port, day) {
  port.onmessage = async ({ data: { id, read, options } }) => {
    try {
      if (!Object.hasOwn(READS, read)) throw new Error(`${read} is not read for the simulator`);
      const value = await READS[read](day, options);
      port.postMessage({ id, value }, value instanceof ArrayBuffer ? [value] : []);
    } catch (error) {
      console.error(`[trade simulator] reading ${read} failed`, error);
      port.postMessage({ id, error: failureReason(error) });
    }
  };
}

export class SimulatorHost {
  constructor(root) { this.root = root; this.round = null; this.day = ""; this.opening = false; }

  /** The page is shown: the round that was left goes on; without one, a day is drawn. */
  async show() { if (!this.round && !this.opening) await this.another(); }
  leave() { this.round?.frame.pause(); }

  async another() {
    this.opening = true;
    this.#end();
    this.root.innerHTML = `<div class="simulator-notice">${loadStateHtml("loading")}</div>`;
    try {
      const { days, checked_at: checked } = await apiGetOk(`${API}/days`);
      if (days.length) this.#open(nextDay(days, { current: this.day }));
      else this.#notice(emptyStateHtml(checked ? "還沒有可以練習的日子：要有台股五檔完整、盤中有美股成交的一天" : "還沒有可以練習的日子：收盤後會自動從錄下的行情整理"));
    } catch (error) {
      console.error("[trade simulator] reading the days failed", error);
      this.#notice(loadStateHtml("failed", failureReason(error)));
    } finally { this.opening = false; }
  }

  #notice(html) {
    this.root.innerHTML = `<div class="simulator-notice">${html}<button class="btn is-compact" type="button">再讀一次</button></div>`;
    this.root.querySelector("button").addEventListener("click", () => { void this.another(); });
  }

  #open(day) {
    this.#end();
    this.day = day;
    const id = `simulator-${crypto.randomUUID()}`, { port1: port, port2: enginePort } = new MessageChannel();
    answerEngine(port, day);
    const frame = openSimulatorFrame(this.root, { round: id, enginePort, on: (message) => {
      if (message.kind === "another") void this.another();
      else if (message.kind === "again") this.#open(day);
      else if (message.kind === "open-window") Promise.resolve(window.desktopAPI?.openDetachedView?.(message.descriptor)).catch((error) => console.error("[trade simulator] opening a window failed", error));
    } });
    this.round = { frame, port };
  }

  #end() { this.round?.frame.close(); this.round?.port.close(); this.round = null; }
}
