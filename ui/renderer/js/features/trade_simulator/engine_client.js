// The page's end of the practice engine (engine/worker.js): its sockets, its API answers and its event streams over one
// message channel. The simulator's frame holds the worker itself; a window opened from it speaks through a
// BroadcastChannel named after the round.
export class EngineClient {
  constructor(post) { this.post = post; this.made = 0; this.waiting = new Map(); this.receivers = new Map(); this.on = {}; }

  receive({ kind, id, ...message }) {
    if (kind === "answer") {
      const { resolve, reject } = this.waiting.get(id);
      this.waiting.delete(id);
      if (message.error === undefined) resolve(message.value); else reject(new Error(message.error));
    } else if (kind === "socket") this.receivers.get(id)?.(message.data);
    else if (kind === "stream") this.receivers.get(id)?.(message.text);
    else this.on[kind]?.(message);
  }

  ask(kind, message = {}) { return new Promise((resolve, reject) => { const id = ++this.made; this.waiting.set(id, { resolve, reject }); this.post({ kind, id, ...message }); }); }

  /** A channel the engine keeps sending on (`socket` or `stream`) until it is closed. */
  open(kind, receiver, message = {}) {
    const id = ++this.made;
    this.receivers.set(id, receiver);
    this.post({ kind: `${kind}.open`, id, ...message });
    return { send: (data) => this.post({ kind: `${kind}.send`, id, data }), close: () => { if (this.receivers.delete(id)) this.post({ kind: `${kind}.close`, id }); } };
  }
}

/** The client of the frame that runs the round. `enginePort` goes on to the worker: this page never sees the day's files. */
export function startEngine(round, enginePort) {
  const worker = new Worker(new URL("./engine/worker.js", import.meta.url), { type: "module" }), client = new EngineClient((message) => worker.postMessage(message));
  worker.onmessage = ({ data }) => client.receive(data);
  worker.onerror = (event) => { console.error("[trade simulator] the engine failed", event.message, event.filename, event.lineno); client.on.failed?.({ error: event.message || "引擎沒有啟動" }); };
  worker.postMessage({ port: enginePort, round }, [enginePort]);
  // The windows opened from this round close with it.
  addEventListener("pagehide", () => { const windows = new BroadcastChannel(round); windows.postMessage({ to: "all", message: { kind: "gone" } }); windows.close(); }, { once: true });
  return client;
}

/** The client of a window opened from a round. */
export function joinRound(round) {
  const from = crypto.randomUUID(), channel = new BroadcastChannel(round), client = new EngineClient((message) => channel.postMessage({ from, message }));
  channel.onmessage = ({ data: { to, message } }) => { if (to === from || to === "all") client.receive(message); };
  addEventListener("pagehide", () => client.post({ kind: "bye" }), { once: true });
  return client;
}
