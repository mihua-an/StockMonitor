"""The Futu provider's delivery to Market Runtime, spread over several processes.

OpenD's pushes come in on one callback thread. Decoding their rows and sending the events in the same process shares
one interpreter lock: at the US open (about 7,000 rows a second) the sender got too little of it, delivered about
2,000 events a second, and the queue ran full (measured 2026-12-17..23). So the daemon only unpacks a push and hands its
rows to the shard of their code; each shard (ingest_shard.py) decodes and delivers its own codes on its own connection.

- A code stays on one shard for the life of the process: its lanes keep the order OpenD pushed them in, and one
  adapter numbers its sequences. ``ShardPlan`` spreads the codes by how much each one delivered before.
- The provider is one process to everyone else: every connection says the same instance, and a shard that ends ends the
  daemon (``on_failed``). Health starts it again and Market Runtime records the restart gap of every partition,
  counted from the last stored print -- the one path for events a provider process held and lost.
- The daemon keeps the adapter control, session evidence and loss reports (``RustDaemonEventSink``), and shows the shards'
  counters added up.
"""
from __future__ import annotations

import json
import logging
import pickle
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Mapping

from service.market.futu.callback import FutuThinCallbackAdapter, _exchange_time, _rows
from service.market.futu.instrument_code import market_of
from service.market.shared.dataflow_health import DataFlowIdentity, dataflow_health_ledger
from service.market.shared.rust_live import RustDaemonEventSink
from service.platform.atomic_files import write_json_atomic
from service.platform.child_process import NO_CONSOLE
from service.platform.failure_record import record_failure
from service.platform.project_root import PROJECT_ROOT

_log = logging.getLogger(__name__)

# Three took 10,000 rows a second with an empty queue (isolated Market Runtime, 2026-12-23); two did not.
SHARDS = 3
# Rows waiting in the daemon for one shard, and events waiting in a shard for Market Runtime.
QUEUE_ROWS = 131_072
# Rows handed over in one write: enough to keep the pipe cheap, small enough that a write never holds much back.
WRITE_ROWS = 2_000
BACKFILL_TIMEOUT_SECONDS = 60.0
LOAD_SAVE_SECONDS = 600.0
LOAD_HALF_LIFE_SECONDS = 86_400.0
SHARD_SCRIPT = PROJECT_ROOT / "backend" / "futu" / "run_ingest_shard.py"


class ShardPlan:
    """Which shard each code belongs to: the heaviest codes first, each to the shard with the least load so far.

    The load is what each code delivered, halved every day, kept in ``path`` across processes. A code it does not know
    goes to the lightest shard when its first row comes."""

    def __init__(self, shards: int, path: Path | None = None, *, now: Callable[[], float] = time.time) -> None:
        self._path = path
        self._now = now
        self._lock = threading.Lock()
        self._shard: dict[str, int] = {}
        self._load = [0.0] * shards
        self._codes = [0] * shards
        self._seen: dict[str, int] = {}
        self._read_at = now()
        self._base = self._read()
        for code, weight in sorted(self._base.items(), key=lambda item: (-item[1], item[0])):
            self._assign(code, weight)

    def _decay(self, since: float) -> float:
        return 0.5 ** (max(0.0, self._now() - since) / LOAD_HALF_LIFE_SECONDS)

    def _read(self) -> dict[str, float]:
        if self._path is None or not self._path.exists():
            return {}
        try:
            saved = json.loads(self._path.read_text(encoding="utf-8"))
            decay = self._decay(float(saved["saved_at"]))
            weights = {str(code): float(rows) * decay for code, rows in saved["rows"].items()}
            return {code: rows for code, rows in weights.items() if rows >= 1.0}
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            record_failure(_log, "reading the Futu shard loads (codes are spread by count)", exc)
            return {}

    def _assign(self, code: str, weight: float) -> int:
        shard = min(range(len(self._load)), key=lambda i: (self._load[i], self._codes[i], i))
        self._shard[code] = shard
        self._load[shard] += weight
        self._codes[shard] += 1
        return shard

    def shard_of(self, code: str, rows: int = 0) -> int:
        with self._lock:
            shard = self._shard.get(code)
            if shard is None:
                shard = self._assign(code, 0.0)
            if rows:
                self._seen[code] = self._seen.get(code, 0) + rows
                if code not in self._base:
                    # No history to go by: what it delivers now is what a later new code is placed against.
                    self._load[shard] += rows
            return shard

    def save(self) -> None:
        if self._path is None:
            return
        with self._lock:
            if not self._seen:
                return
            decay = self._decay(self._read_at)
            rows = {code: self._base.get(code, 0.0) * decay + self._seen.get(code, 0) for code in {*self._base, *self._seen}}
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            write_json_atomic(self._path, {"saved_at": self._now(), "rows": {c: round(n, 1) for c, n in sorted(rows.items())}})
        except OSError as exc:
            record_failure(_log, "saving the Futu shard loads", exc)

    def snapshot(self) -> list[list[str]]:
        with self._lock:
            return [sorted(code for code, shard in self._shard.items() if shard == i) for i in range(len(self._load))]


class _Shard:
    """One shard process and the rows waiting for it. Its end is ``on_ended`` unless it was closed."""

    def __init__(self, index: int, *, on_message: Callable[["_Shard", tuple[Any, ...]], None],
                 on_ended: Callable[["_Shard", str], None], capacity: int = QUEUE_ROWS) -> None:
        self.index = index
        self.state: dict[str, Any] = {}
        self.reported_at: float | None = None
        self.receipt: dict[str, Any] | None = None
        self.closed = threading.Event()
        self.process: subprocess.Popen | None = None
        self._on_message = on_message
        self._on_ended = on_ended
        self._capacity = capacity
        self._waiting: deque[tuple[tuple[Any, ...], int]] = deque()
        self._waiting_rows = 0
        self._ready = threading.Condition()
        self._threads: list[threading.Thread] = []

    def start(self, config: Mapping[str, Any]) -> None:
        self.process = subprocess.Popen([sys.executable, str(SHARD_SCRIPT)], cwd=str(PROJECT_ROOT), stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=NO_CONSOLE)
        with self._ready:
            self._waiting.appendleft((("start", dict(config)), 0))
        for target, name in ((self._write, "Write"), (self._read, "Read"), (self._read_errors, "Errors")):
            thread = threading.Thread(target=target, name=f"FutuShard{self.index}{name}", daemon=True)
            thread.start()
            self._threads.append(thread)

    def put(self, message: tuple[Any, ...], rows: int = 0) -> bool:
        """Queue one message without waiting. False: its rows do not fit."""
        with self._ready:
            if rows and self._waiting_rows + rows > self._capacity:
                return False
            self._waiting.append((message, rows))
            self._waiting_rows += rows
            self._ready.notify()
        return True

    @property
    def waiting_rows(self) -> int:
        return self._waiting_rows

    def _write(self) -> None:
        stdin = self.process.stdin
        while True:
            batch: list[tuple[Any, ...]] = []
            with self._ready:
                while not self._waiting:
                    self._ready.wait()
                taken = 0
                while self._waiting and taken < WRITE_ROWS:
                    message, rows = self._waiting.popleft()
                    batch.append(message)
                    taken += max(1, rows)
                    if message[0] == "start":
                        break
                self._waiting_rows -= sum(len(m[3]) for m in batch if m[0] == "rows")
            try:
                stdin.write(pickle.dumps(batch, pickle.HIGHEST_PROTOCOL))
                stdin.flush()
            except OSError:  # not an error: the shard ended; the reader sees the same end and reports it
                return
            if batch[-1][0] == "close":
                return

    def _read(self) -> None:
        stdout = self.process.stdout
        why = "its output ended"
        while True:
            try:
                message = pickle.load(stdout)
            except EOFError:  # not an error: the end is judged below
                break
            except Exception as exc:  # not an error: unreadable output is an end like any other, recorded with its reason below
                why = f"unreadable output: {type(exc).__name__}: {exc}"
                break
            try:
                self._on_message(self, message)
            except Exception as exc:  # noqa: BLE001 -- one message must not end the reader of all the others
                record_failure(_log, f"handling a {message[0]} message of Futu ingest shard {self.index}", exc)
        if self.receipt is None:
            try:
                why = f"{why}, exit code {self.process.wait(timeout=2.0)}"
            except subprocess.TimeoutExpired:  # not an error: said in the reason
                why = f"{why}, still running"
            self._on_ended(self, why)
        self.closed.set()

    def _read_errors(self) -> None:
        """What the process prints: nothing in normal running; why it failed when it ends before it can log."""
        for line in self.process.stderr:
            _log.warning("[shard %d] %s", self.index, line.decode("utf-8", errors="replace").rstrip())

    def kill(self) -> None:
        if self.process is not None and self.process.poll() is None:
            self.process.kill()

    def reap(self, timeout: float) -> bool:
        """Wait for the closed process to end; one still there is killed. True: it ended by itself."""
        if self.process is None:
            return True
        try:
            self.process.wait(timeout=max(0.0, timeout))
            ended = True
        except subprocess.TimeoutExpired:  # not an error: the caller's receipt says it did not end by itself
            ended = False
            self.kill()
            self.process.wait(timeout=5.0)
        for thread in self._threads[1:]:
            thread.join(1.0)     # they end with the process: its last lines are read before its pipes close
        for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
            try:
                stream.close()
            except OSError:  # not an error: the other end is gone
                pass
        return ended


# Counters of RustDaemonEventSink.stats() that add up over the shards.
_SUMMED = ("queue_depth", "capacity", "accepted", "acked", "rejected", "dropped", "refused_after_stop", "duplicate_after_retry",
           "short_acks", "closed_partition", "losses_waiting", "losses_held", "losses_reported", "transport_errors", "pending",
           "durable_held", "durable_pending", "durable_confirmed", "durable_resent")


def _add_counts(target: dict[str, int], source: Mapping[str, Any]) -> None:
    for key, count in source.items():
        target[key] = target.get(key, 0) + int(count)


class FutuIngestShards:
    """The provider's event sink over its shard processes: what FutuMarketService and its lifecycle use of
    ``RustDaemonEventSink``, plus the hand-over of rows (``deliver``) the daemon's callback adapter uses."""

    def __init__(self, *, control: RustDaemonEventSink | None = None, shards: int = SHARDS, load_path: Path | None = None,
                 queue_rows: int = QUEUE_ROWS, on_failed: Callable[[str], None] | None = None,
                 url: str | None = None, token: str | None = None) -> None:
        self._url, self._token = url, token
        self._control = control or RustDaemonEventSink(source="futu", url=url, token=token)
        self.evidence = self._control.evidence
        self.plan = ShardPlan(shards, load_path)
        self._queue_rows = queue_rows
        self._shards = [_Shard(i, on_message=self._message, on_ended=self._ended, capacity=queue_rows) for i in range(shards)]
        self._on_failed = on_failed
        self.observe: Callable[[int, str, str, int], None] | None = None
        self._lock = threading.Lock()
        self._accepting = True
        self._started = False
        self._closing = False
        self._failed: str | None = None
        self._refused_after_stop = 0
        self._dropped = 0
        self._requests = 0
        self._verdicts: dict[int, Callable[[bool, str | None], None]] = {}
        self._backfills: dict[int, tuple[threading.Event, list[Any]]] = {}
        self._save_stop = threading.Event()

    # ------------------------------------------------------------------ adapter control (the daemon's own connection)
    def register_adapter(self, **kwargs: Any) -> None:
        self._control.register_adapter(**kwargs)

    def set_max_subscriptions(self, max_subscriptions: int, **kwargs: Any) -> None:
        self._control.set_max_subscriptions(max_subscriptions, **kwargs)

    def subscriptions_changed(self) -> None:
        self._control.subscriptions_changed()

    def us_session(self) -> tuple[dict[str, Any] | None, str | None]:
        return self._control.us_session()

    def report_outage(self, instruments: Any, from_ns: int, to_ns: int, *, connection: str) -> None:
        self._control.report_outage(instruments, from_ns, to_ns, connection=connection)

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
        self._control.start()
        config = {"url": self._url, "token": self._token, "instance": self._control.instance, "capacity": self._queue_rows}
        for shard in self._shards:
            shard.start(config)
        threading.Thread(target=self._save_loads, name="FutuShardLoads", daemon=True).start()

    def _save_loads(self) -> None:
        while not self._save_stop.wait(LOAD_SAVE_SECONDS):
            self.plan.save()

    def stop_admission(self) -> None:
        with self._lock:
            self._accepting = False
        self._control.stop_admission()

    def close(self, *, timeout: float = 1.5) -> dict[str, Any]:
        """Deliver what was admitted, bounded by ``timeout``: the rows still waiting go to their shard ahead of the close."""
        self.stop_admission()
        with self._lock:
            self._closing = True
            started = self._started
        self._save_stop.set()
        self.plan.save()
        deadline = time.monotonic() + max(0.0, float(timeout))
        receipts: list[dict[str, Any]] = []
        if started:
            for shard in self._shards:
                shard.put(("close", max(0.0, float(timeout))))
            for shard in self._shards:
                # The shard has the whole timeout to drain, then says so: one more second for that answer.
                shard.closed.wait(max(0.0, deadline + 1.0 - time.monotonic()))
                ended = shard.reap(1.0 if shard.receipt is not None else 0.0)
                receipts.append({"shard": shard.index, "ok": False, "error": "no close receipt", **(shard.receipt or {}),
                                 "process_ended": ended, "rows_not_handed_over": shard.waiting_rows})
        control = self._control.close(timeout=max(0.2, deadline - time.monotonic()))
        total = {key: sum(int(r.get(key) or 0) for r in receipts)
                 for key in ("queue_unfinished", "pending", "durable_pending", "acked", "accepted")}
        return {**total, "ok": bool(control["ok"] and all(r["ok"] and r["process_ended"] and not r["rows_not_handed_over"]
                                                         for r in receipts)),
                "control": control, "shards": receipts}

    def _ended(self, shard: _Shard, why: str) -> None:
        """A shard ended without being closed: with it go the events it held, so the provider ends (module docstring)."""
        with self._lock:
            if self._closing or self._failed is not None:
                return
            self._failed = f"Futu ingest shard {shard.index} ended: {why}"
            self._accepting = False
            waiting = list(self._backfills.values())
        self._control.stop_admission()
        record_failure(_log, "delivering Futu events", RuntimeError(self._failed), level=logging.ERROR)
        for done, answer in waiting:
            answer[:] = [0, 0, self._failed]
            done.set()
        if self._on_failed is not None:
            self._on_failed(self._failed)

    # ------------------------------------------------------------------ rows to the shards
    def deliver(self, generation: int, kind: str, code: str, rows: list[dict[str, Any]], arrival_ns: int) -> bool:
        """Hand ``code``'s rows to its shard without waiting. False: refused (the provider is stopping) or lost (the
        shard's queue is full: counted and reported to Market Runtime as a gap)."""
        if not self._accepting:
            # not an error: the process is ending; its successor's restart gap covers them (RustDaemonEventSink.publish).
            with self._lock:
                self._refused_after_stop += len(rows)
            return False
        if self._shards[self.plan.shard_of(code, len(rows))].put(("rows", generation, kind, rows, arrival_ns), len(rows)):
            return True
        with self._lock:
            self._dropped += len(rows)
        market = market_of(code)
        for row in rows:
            self._control.report_dropped("futu", market, code, _exchange_time(kind, row, market)[0])
        return False

    def _request(self) -> int:
        self._requests += 1
        return self._requests

    def publish_reference(self, generation: int, code: str, trading_date: str, data: Mapping[str, Any],
                          on_verdict: Callable[[bool, str | None], None]) -> bool:
        with self._lock:
            if not self._accepting:
                return False
            request = self._request()
            self._verdicts[request] = on_verdict
        return self._shards[self.plan.shard_of(code)].put(("reference", request, generation, code, trading_date, dict(data)))

    def publish_backfill(self, generation: int, code: str, rows: list[dict[str, Any]], cutoff_ns: int) -> tuple[int, int]:
        """The shard's (published, skipped); it goes behind the rows already waiting, so this waits for them too."""
        done, answer = threading.Event(), []
        with self._lock:
            if not self._accepting:
                raise RuntimeError(self._failed or "the Futu provider is stopping")
            request = self._request()
            self._backfills[request] = (done, answer)
        try:
            self._shards[self.plan.shard_of(code)].put(("backfill", request, generation, code, rows, cutoff_ns))
            if not done.wait(BACKFILL_TIMEOUT_SECONDS):
                raise TimeoutError(f"the ingest shard did not answer the backfill of {code} within {BACKFILL_TIMEOUT_SECONDS:.0f} s")
        finally:
            with self._lock:
                self._backfills.pop(request, None)
        published, skipped, error = answer
        if error:
            raise RuntimeError(error)
        return published, skipped

    # ------------------------------------------------------------------ what the shards say
    def _message(self, shard: _Shard, message: tuple[Any, ...]) -> None:
        kind = message[0]
        if kind == "report":
            self._take_state(shard, message[1])
        elif kind == "log":
            _, name, level, text = message
            logging.getLogger(name).log(level, "[shard %d] %s", shard.index, text)
        elif kind == "verdict":
            _, request, accepted, reason = message
            with self._lock:
                on_verdict = self._verdicts.pop(request, None)
            if on_verdict is not None:
                on_verdict(accepted, reason)
        elif kind == "backfill":
            _, request, *answer = message
            with self._lock:
                waiting = self._backfills.get(request)
            if waiting is not None:
                waiting[1][:] = answer
                waiting[0].set()
        elif kind == "closed":
            self._take_state(shard, message[2])
            shard.receipt = message[1]
        else:
            raise ValueError(f"unknown message {kind!r}")

    def _take_state(self, shard: _Shard, state: dict[str, Any]) -> None:
        for row in state.pop("stages"):
            identity = DataFlowIdentity(**{name: row[name] for name in DataFlowIdentity.__dataclass_fields__})
            for count, accepted in ((row["accepted"], True), (row["failed"], False)):
                if count:
                    dataflow_health_ledger.observe(row["stage"], lane=row["lane"], identity=identity, accepted=accepted, count=count,
                                                   error="" if accepted else str(row["last_error"] or ""),
                                                   observed_epoch_ns=row["last_observed_epoch_ns"])
        observed = state.pop("observed")
        shard.state, shard.reported_at = state, time.monotonic()
        if self.observe is not None:
            for (code, kind), count in observed.items():
                self.observe(state["generation"], code, kind, count)

    def shard_pids(self) -> list[int]:
        return [shard.process.pid for shard in self._shards if shard.process is not None and shard.process.poll() is None]

    def stats(self) -> dict[str, Any]:
        """The sink's figures of the whole provider: the shards' added up, with the rows waiting to reach them."""
        states = [(shard, shard.state.get("sink") or {}) for shard in self._shards]
        result = self._control.stats()
        for key in _SUMMED:
            result[key] = int(result.get(key) or 0) + sum(int(sink.get(key) or 0) for _, sink in states)
        # The control sink queues no market event: its room is no room for them.
        result["capacity"] = sum(int(sink.get("capacity") or 0) for _, sink in states) + self._queue_rows * len(self._shards)
        result["queue_depth"] += sum(shard.waiting_rows for shard in self._shards)
        missing = dict(result["missing_exchange_time"])
        for _, sink in states:
            _add_counts(missing, sink.get("missing_exchange_time") or {})
            for key in ("last_missing_time", "last_rejection", "last_error"):
                result[key] = result[key] or sink.get(key)
        with self._lock:
            result.update(missing_exchange_time=missing, accepting=self._accepting,
                          dropped=result["dropped"] + self._dropped,
                          refused_after_stop=result["refused_after_stop"] + self._refused_after_stop,
                          last_error=self._failed or result["last_error"])
        now, codes = time.monotonic(), self.plan.snapshot()
        result["shards"] = [{"shard": shard.index, "pid": shard.process.pid if shard.process else None, "codes": codes[shard.index],
                             "rows_waiting": shard.waiting_rows, "rows_done": shard.state.get("rows_done", 0),
                             "reported_seconds_ago": None if shard.reported_at is None else round(now - shard.reported_at, 3),
                             **{key: sink.get(key) for key in ("queue_depth", "accepted", "acked", "rejected", "dropped",
                                                               "durable_pending", "transport_errors", "last_error")}}
                            for shard, sink in states]
        return result

    def health(self) -> dict[str, Any]:
        running = self._started and not self._closing and self._failed is None
        return {"state": "RUNNING" if running else "STOPPED", "running": running, "native_available": True,
                "reference": False, "authority": "market_runtime", **self.stats()}

    def adapter_states(self) -> list[dict[str, Any]]:
        return [state for shard in self._shards if (state := shard.state.get("adapter"))]


class ShardedFutuCallbackAdapter(FutuThinCallbackAdapter):
    """OpenD's handlers in the daemon: a push is unpacked by the SDK and its rows go to the shards, undecoded."""

    def __init__(self, shards: FutuIngestShards, *, generation: Callable[[], int],
                 observe: Callable[[str, str, int], None] | None = None) -> None:
        super().__init__(shards, generation=generation)
        self._shards = shards
        self._lane_seen = observe
        shards.observe = self._observed

    def _observed(self, generation: int, code: str, kind: str, count: int) -> None:
        # Evidence of an earlier OpenD connection says nothing about the lanes of this one.
        if self._lane_seen is not None and generation == max(0, int(self._generation())):
            self._lane_seen(code, kind, count)

    def _publish(self, kind: str, raw: Any, arrival_ns: int | None = None) -> dict[str, Any]:
        arrival_ns = arrival_ns or time.time_ns()
        generation = max(0, int(self._generation()))
        by_code: dict[str, list[dict[str, Any]]] = {}
        accepted, rejected = 0, {}
        for row in raw if isinstance(raw, (list, tuple)) else [raw]:
            code = str(row.get("code") or "").strip().upper()
            if not code:
                self._record_rejection(kind, "missing_code", row)
                rejected["missing_code"] = rejected.get("missing_code", 0) + 1
            else:
                by_code.setdefault(code, []).append(row)
        for code, rows in by_code.items():
            if self._shards.deliver(generation, kind, code, rows, arrival_ns):
                accepted += len(rows)
            else:
                for _ in rows:
                    self._record_rejection(kind, "rust_rejected", code)
                rejected["rust_rejected"] = rejected.get("rust_rejected", 0) + len(rows)
        return {"accepted": accepted, "rejected": sum(rejected.values()), "rejected_by_reason": rejected}

    def publish_minute_backfill(self, code: str, rows: Any, cutoff_ns: int) -> tuple[int, int]:
        return self._shards.publish_backfill(max(0, int(self._generation())), str(code).strip().upper(), _rows(rows), int(cutoff_ns))

    def publish_reference(self, code: str, trading_date: str, data: Mapping[str, Any],
                          on_verdict: Callable[[bool, str | None], None]) -> bool:
        return self._shards.publish_reference(max(0, int(self._generation())), str(code).strip().upper(), str(trading_date),
                                              data, on_verdict)

    def snapshot(self) -> dict[str, Any]:
        """This adapter's own figures with the shards' decoding counters added."""
        result = super().snapshot()
        for state in self._shards.adapter_states():
            for key in ("rejected", "missing_exchange_time", "cached_books"):
                result[key] += int(state[key])
            for key in ("invalid_optional_fields", "unpriced_quotes", "rejections_by_reason"):
                _add_counts(result[key], state[key])
            for key in ("last_rejection", "unpriced_quote_last", "cached_book_last"):
                result[key] = state[key] or result[key]
        return result
