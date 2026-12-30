// What stands in for the App around 即時報價 in the simulator's frame: its socket, its API, window.desktopAPI and where it
// keeps its choices. All of it is the practice engine's (engine_client.js); the frame has no preload, no address and no
// credential, so what is not answered here does not exist. Installed before any of the App's modules is imported.
import { streamEvent } from "./engine/answers.js";

const HOST = "simulator.invalid", PREFIX = "tradeSimulator:";

/** The App's stored choices, seen as they are until one is made here; what is chosen here is kept under its own name,
 * so a practice never changes the App. */
export class PracticeStorage {
  constructor(storage) { this.storage = storage; this.removed = new Set(); }
  getItem(key) { return this.removed.has(String(key)) ? null : this.storage.getItem(PREFIX + key) ?? this.storage.getItem(String(key)); }
  setItem(key, value) { this.removed.delete(String(key)); this.storage.setItem(PREFIX + key, value); }
  removeItem(key) { this.removed.add(String(key)); this.storage.removeItem(PREFIX + key); }
}

function socketClass(client) {
  return class PracticeSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor() {
      super();
      this.readyState = PracticeSocket.CONNECTING;
      this.link = client.open("socket", (data) => this.dispatchEvent(new MessageEvent("message", { data })));
      queueMicrotask(() => { this.readyState = PracticeSocket.OPEN; this.dispatchEvent(new Event("open")); });
    }
    send(data) { this.link.send(data); }
    close(code = 1000, reason = "") {
      if (this.readyState === PracticeSocket.CLOSED) return;
      this.readyState = PracticeSocket.CLOSED; this.link.close();
      queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: true })));
    }
  };
}

function eventStream(client, path, signal) {
  const encoder = new TextEncoder();
  let link;
  return new Response(new ReadableStream({
    start(controller) {
      link = client.open("stream", (text) => controller.enqueue(encoder.encode(text)), { path });
      signal?.addEventListener("abort", () => { link.close(); controller.error(signal.reason); }, { once: true });
    },
    cancel() { link.close(); },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function answeredFetch(client, page) {
  return async (input, init = {}) => {
    const url = new URL(input, page.location.href);
    if (url.host !== HOST) {
      // The App's own page parts (pages/*.html); no other address is reached from here.
      if (!url.href.startsWith(new URL("./", page.location.href).href)) throw new TypeError(`${url.origin} is not reached from the simulator`);
      return page.nativeFetch(url, init);
    }
    if (streamEvent(url.pathname)) return eventStream(client, url.pathname, init.signal);
    const value = await client.ask("api", { method: String(init.method || "GET").toUpperCase(), path: url.pathname, query: url.search, body: init.body ? JSON.parse(init.body) : null });
    if (value === undefined) console.warn(`[trade simulator] nothing answers ${url.pathname}`);
    return Response.json(value ?? { ok: false, error: "NOT_IN_THE_SIMULATOR" }, { status: value === undefined ? 404 : 200 });
  };
}

/** `openWindow(descriptor)`: a detached K-bar or event window of this round. `colors`: the App's quote colours, and
 * `onColors(listener)` their changes. `descriptor`: what a detached window shows, in one. */
export function installSimulatedBrowser({ client, openWindow, detachedWindows, colors, onColors, descriptor = null, target = globalThis.window }) {
  const nativeFetch = target.fetch.bind(target), subscribeNothing = () => () => {};
  const read = (name) => (...args) => client.ask("desktop", { name, args });
  target.fetch = answeredFetch(client, { location: target.location, nativeFetch });
  target.WebSocket = socketClass(client);
  Object.defineProperty(target, "localStorage", { value: new PracticeStorage(target.localStorage), configurable: true });
  target.desktopAPI = {
    sourceSettings: { enabled_sources: ["shioaji", "futu"], sources: {} },
    networkManifest: { services: { simulator: { url: `http://${HOST}` } }, routes: [["/api/", "simulator"]] },
    liveEngineConnection: { url: `ws://${HOST}`, expected: { service_id: "market_runtime", protocol: 2 } },
    detachedWindows, colorPreferences: colors, onColorPreferencesChanged: onColors,
    loadWatchPagesLocal: read("loadWatchPagesLocal"), productCatalogNames: read("productCatalogNames"), searchProductCatalogLocal: read("searchProductCatalogLocal"),
    openDetachedView: async (wanted) => openWindow(wanted),
    onDetachedViewDescriptor: (listener) => { if (descriptor) queueMicrotask(() => listener(descriptor)); return () => {}; },
    waitForFutuProvider: async () => ({ status: "ready" }), waitForMarketRuntime: async () => ({ status: "ready" }), getProviderSdkStatus: async () => ({ ok: true, installed: true }),
    onProductCatalogChanged: subscribeNothing, onWatchPagesChanged: subscribeNothing, onAppClosing: subscribeNothing,
    // Nothing should ever have to be made good here; when something is, the App's error log says so.
    reportRemediation: (event) => console.error("[trade simulator] a remediation ran inside the practice", event.mechanism_id, event.trigger_reason),
  };
}
