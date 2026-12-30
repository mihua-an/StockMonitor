// The practice engine's thread. It alone holds the whole recorded day; the pages are sent what had happened by the time
// shown and nothing else, and it holds no address and no credential: what it needs of the App it asks the main window
// for, over the port it is started with (simulator_host.js answers).
//
// Its pages are 即時報價 in the simulator's frame (this worker's own messages) and any K-bar or event window opened from it
// (a BroadcastChannel named after the round). Both speak the same few messages (engine_client.js is the page's end).
import { Answers, streamEvent, streamsDesk } from "./answers.js";
import { RecordedDay } from "./recorded_day.js";
import { RoundResult } from "./round_result.js";
import { Viewer } from "./viewer.js";

let day = null, answers = null, result = null, host = null;
const connections = new Map();
const waiting = new Map();
let asked = 0;

/** One read of the main window's (simulator_host.js READS). */
function ask(read, options = {}) {
  return new Promise((resolve, reject) => { const id = ++asked; waiting.set(id, { resolve, reject }); host.postMessage({ id, read, options }); });
}

/** Where the replay stands: all the control bar shows. `open` and `close`: the session's first and last minute. */
const clock = () => ({ now: day.now, open: day.hours.open, close: day.hours.close, playing: day.playing, speed: day.speed, ended: day.ended, traded: day.desk.orders.length > 0, missing: day.missing });

class Connection {
  constructor(post) { this.post = post; this.sockets = new Map(); this.streams = new Map(); }

  receive({ kind, id, ...message }) {
    if (kind === "socket.open") this.sockets.set(id, new Viewer(day, (type, payload) => this.post({ kind: "socket", id, data: JSON.stringify({ type, payload }) })));
    else if (kind === "socket.send") { const { type, payload } = JSON.parse(message.data); this.sockets.get(id)?.receive(type, payload || {}); }
    else if (kind === "socket.close") this.sockets.delete(id);
    else if (kind === "stream.close") this.streams.delete(id);
    else if (kind === "stream.open") { this.streams.set(id, message.path); this.tell(message.path, id); }
    else this.#answer(kind, id, message);
  }

  async #answer(kind, id, message) {
    try {
      this.post({ kind: "answer", id, value: await ANSWERS[kind](message) });
    } catch (error) {
      console.error(`[trade simulator] ${kind} ${message.path || message.name || ""} failed`, error);
      this.post({ kind: "answer", id, error: error.message });
    }
  }

  /** A server-sent stream's event, as the App's API writes it. */
  tell(path, id) { this.post({ kind: "stream", id, text: `event: ${streamEvent(path)}\ndata: ${JSON.stringify({ revision: day.desk.revision })}\n\n` }); }
  deskChanged() { for (const [id, path] of this.streams) if (streamsDesk(path)) this.tell(path, id); }
  beat() { for (const id of this.streams.keys()) this.post({ kind: "stream", id, text: ": heartbeat\n\n" }); }
  step() { for (const viewer of this.sockets.values()) viewer.step(); }
}

const ANSWERS = {
  api: ({ method, path, query, body }) => answers.api(method, path, new URLSearchParams(query), body),
  desktop: ({ name, args }) => answers.desktop(name, args),
  control({ act, value }) { if (act === "play") day.play(); else if (act === "pause") day.pause(); else if (act === "speed") day.setSpeed(value); else if (act === "finish") day.finish(); else throw new Error(`unknown control ${act}`); },
  /** The finished round, kept in the practice record once; `rounds` is that record. */
  async result() {
    result ??= new RoundResult(day);
    result.saved ??= result.record ? ask("keep-round", { round: result.record }) : ask("rounds");
    const { stocks } = result;
    const { hours } = day;
    try { return { stocks, hours, rounds: (await result.saved).rounds }; }
    catch (error) { result.saved = null; console.error("[trade simulator] keeping the round failed", error); return { stocks, hours, rounds: [], error: error.message }; }
  },
  "by-rule": ({ code, stop, take }) => result.byRule(code, { stop, take }),
};

/** Starts the round: the day's files are read by the main window and come here, never to the page. */
async function start({ port, round }) {
  host = port;
  host.onmessage = ({ data }) => { const { resolve, reject } = waiting.get(data.id); waiting.delete(data.id); if (data.error) reject(new Error(data.error)); else resolve(data.value); };
  const [session, doc, trades, books] = await Promise.all([ask("session"), ...["day.json.zst", "trades.zst", "books.zst"].map((name) => ask("file", { name }))]);
  day = new RecordedDay({ session, doc: JSON.parse(new TextDecoder().decode(doc)), trades, books });
  answers = new Answers(day, ask);
  const everyone = (act) => { for (const connection of connections.values()) act(connection); };
  day.onDesk = () => everyone((connection) => connection.deskChanged());
  setInterval(() => everyone((connection) => connection.beat()), 20000);

  const page = new Connection((message) => postMessage(message));
  connections.set("page", page);
  onmessage = ({ data }) => page.receive(data);
  const windows = new BroadcastChannel(round);
  windows.onmessage = ({ data: { from, message } }) => {
    if (!from) return;
    if (message.kind === "bye") { connections.delete(from); return; }
    if (!connections.has(from)) connections.set(from, new Connection((answer) => windows.postMessage({ to: from, message: answer })));
    connections.get(from).receive(message);
  };

  day.subscribe(() => { everyone((connection) => connection.step()); day.sent(); page.post({ kind: "clock", ...clock() }); });
  // The US stocks with an order book that day: the selected one is one of them.
  page.post({ kind: "ready", us: [...day.us].map(([code, { tape }]) => ({ code, book: tape.bookCount > 0 })), indexes: [...day.industries.keys()], ...clock() });
}

onmessage = ({ data }) => { start(data).catch((error) => { console.error("[trade simulator] the day could not be opened", error); postMessage({ kind: "failed", error: error.message }); }); };
