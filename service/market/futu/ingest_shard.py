"""One ingest shard: a process that decodes part of the Futu provider's rows and delivers them to Market Runtime.

It is part of the provider, not a service of its own: started by the Futu daemon (ingest_shards.py), it says the
daemon's own instance to Market Runtime and lives exactly as long. Rows arrive on stdin, everything it has to say goes
to stdout, both as pickled messages:

  in   ("start", {...})                                      once, first
       ("rows", generation, kind, rows, arrival_ns)
       ("backfill", id, generation, code, rows, cutoff_ns)
       ("reference", id, generation, code, trading_date, data)
       ("close", timeout_seconds)                            last
  out  ("report", {...})                                     every REPORT_SECONDS
       ("backfill", id, published, skipped, error)
       ("verdict", id, accepted, reason)
       ("log", logger, level, text)
       ("closed", receipt, {...})

stdin at its end means the daemon is gone: the shard ends at once. What it still held is part of the restart gap,
which Market Runtime counts from each code's last stored print.
"""
from __future__ import annotations

import logging
import os
import pickle
import sys
import threading
import time
from typing import Any, BinaryIO

REPORT_SECONDS = 0.5
_log = logging.getLogger(__name__)


class _Replies:
    """The one writer of this process's messages to the daemon."""

    def __init__(self, stream: BinaryIO) -> None:
        self._stream = stream
        self._lock = threading.Lock()

    def send(self, message: tuple[Any, ...]) -> None:
        data = pickle.dumps(message, pickle.HIGHEST_PROTOCOL)
        try:
            with self._lock:
                self._stream.write(data)
                self._stream.flush()
        except OSError:  # not an error: the daemon is gone, and so is whoever would read this; stdin ends too
            os._exit(1)


class _ForwardedLog(logging.Handler):
    """This process's records, written by the daemon into its own log (one writer per log file)."""

    def __init__(self, replies: _Replies) -> None:
        super().__init__()
        self._replies = replies

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._replies.send(("log", record.name, record.levelno, self.format(record)))
        except Exception:  # not an error of the shard: logging's own rule for a record it cannot write
            self.handleError(record)


def _forward_logging(replies: _Replies) -> None:
    from service.platform.logging_setup import NOISY_WIRE_LOGGERS

    root = logging.getLogger()
    root.handlers[:] = [_ForwardedLog(replies)]
    root.setLevel(logging.DEBUG)
    for name in NOISY_WIRE_LOGGERS:
        logging.getLogger(name).setLevel(logging.WARNING)
    threading.excepthook = lambda args: _log.error(
        "thread %s ended", args.thread.name if args.thread else "?", exc_info=(args.exc_type, args.exc_value, args.exc_traceback))


class IngestShard:
    """The provider's own decoder and sink, fed from the daemon's messages."""

    def __init__(self, config: dict[str, Any], replies: _Replies) -> None:
        from service.market.futu.callback import FutuThinCallbackAdapter
        from service.market.shared.dataflow_health import dataflow_health_ledger
        from service.market.shared.rust_live import RustDaemonEventSink

        self._replies = replies
        self._generation = 0
        # What came through since the last report: (code, kind) -> events, of the generation being decoded.
        self._observed: dict[tuple[str, str], int] = {}
        self._observed_lock = threading.Lock()
        self._ledger = dataflow_health_ledger
        self._ledger_told: dict[str, tuple[int, int]] = {}
        self._report_lock = threading.Lock()
        self._rows_done = 0
        self.sink = RustDaemonEventSink(source="futu", url=config["url"], token=config["token"],
                                        capacity=config["capacity"], instance=config["instance"])
        self.adapter = FutuThinCallbackAdapter(self.sink, generation=lambda: self._generation, observe=self._observe)

    def _observe(self, code: str, kind: str) -> None:
        with self._observed_lock:
            self._observed[(code, kind)] = self._observed.get((code, kind), 0) + 1

    def _enter_generation(self, generation: int) -> None:
        """Lane evidence belongs to one OpenD connection: what the last one delivered is reported as that one's."""
        if generation != self._generation:
            self.report()
            self._generation = generation

    def handle(self, message: tuple[Any, ...]) -> None:
        kind = message[0]
        if kind == "rows":
            _, generation, lane, rows, arrival_ns = message
            self._enter_generation(generation)
            self.adapter._publish(lane, rows, arrival_ns)
            self._rows_done += len(rows)
        elif kind == "backfill":
            _, request, generation, code, rows, cutoff_ns = message
            self._enter_generation(generation)
            published = skipped = 0
            error = None
            try:
                published, skipped = self.adapter.publish_minute_backfill(code, rows, cutoff_ns)
            except Exception as exc:
                _log.exception("publishing the earlier minutes of %s failed", code)
                error = f"{type(exc).__name__}: {exc}"
            self._replies.send(("backfill", request, published, skipped, error))
        elif kind == "reference":
            _, request, generation, code, trading_date, data = message
            self._enter_generation(generation)

            def verdict(accepted: bool, reason: str | None) -> None:
                self._replies.send(("verdict", request, accepted, reason))

            try:
                if not self.adapter.publish_reference(code, trading_date, data, verdict):
                    verdict(False, "not queued: the shard's queue to Market Runtime is full or closed")
            except Exception as exc:
                _log.exception("publishing the reference of %s failed", code)
                verdict(False, f"{type(exc).__name__}: {exc}")
        else:
            raise ValueError(f"unknown message {kind!r}")

    def _stage_deltas(self) -> list[dict[str, Any]]:
        """What the dataflow stages counted since the last report, with each stage's newest identity."""
        moved = []
        for key, row in self._ledger.snapshot()["stages"].items():
            accepted, failed = int(row["accepted"]), int(row["failed"])
            told = self._ledger_told.get(key, (0, 0))
            if (accepted, failed) == told:
                continue
            self._ledger_told[key] = (accepted, failed)
            moved.append({**row, "accepted": accepted - told[0], "failed": failed - told[1]})
        return moved

    def _state(self) -> dict[str, Any]:
        with self._observed_lock:
            observed, self._observed = self._observed, {}
        return {"generation": self._generation, "observed": observed, "sink": self.sink.stats(),
                "adapter": self.adapter.snapshot(), "stages": self._stage_deltas(), "rows_done": self._rows_done}

    def report(self) -> None:
        with self._report_lock:      # reports are sent in the order their counts were taken
            self._replies.send(("report", self._state()))

    def _report_forever(self) -> None:
        while True:
            time.sleep(REPORT_SECONDS)
            self.adapter.settle_rejections(time.monotonic())
            self.report()

    def run(self, stdin: BinaryIO) -> None:
        self.sink.start()
        self.report()
        threading.Thread(target=self._report_forever, name="FutuShardReport", daemon=True).start()
        while True:
            try:
                messages = pickle.load(stdin)
            except (EOFError, OSError):  # not an error: the daemon is gone (module docstring)
                os._exit(1)
            for message in messages:
                if message[0] == "close":
                    receipt = self.sink.close(timeout=message[1])
                    self._finish(receipt)
                    return
                self.handle(message)

    def _finish(self, receipt: dict[str, Any]) -> None:
        from service.platform import remediation
        from service.platform.failure_record import flush_failure_repeats

        self.adapter.settle_rejections()
        flush_failure_repeats()
        remediation.emitter().flush(timeout=0.5)
        with self._report_lock:
            self._replies.send(("closed", receipt, self._state()))


def main() -> None:
    # stdout carries messages: anything printed goes to stderr instead of between them.
    replies = _Replies(os.fdopen(os.dup(sys.stdout.fileno()), "wb"))
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    stdin = sys.stdin.buffer
    _forward_logging(replies)
    try:
        [(kind, config)] = pickle.load(stdin)
        if kind != "start":
            raise ValueError(f"the first message must be start, not {kind!r}")
        IngestShard(config, replies).run(stdin)
    except Exception:
        _log.exception("futu ingest shard ended")
        os._exit(1)
