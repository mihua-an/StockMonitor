"""The slots a training run has finished, kept until the run has gone live: a run that is stopped (its time limit, a
restart) is not trained from the start again.

Each finished slot's result is written as soon as its model is registered. The next run uses it only when nothing that
decides the result differs: the whole ``identity`` (trainer.run_identity: the dataset's content, the split, the recipe,
the training code itself and the libraries) equals the recorded one, and the registered model still is the recorded
one. Any difference, or a record that cannot be read, and the slot is trained.
"""
from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path
from typing import Any

from service.platform.atomic_files import write_json_atomic
from service.platform.failure_record import record_failure

_failure_log = logging.getLogger(__name__)

SCHEMA = "finished-slots-v1"
CODE_ROOT = Path(__file__).resolve().parent


def code_digest() -> str:
    """The training code: every module of this package and the manifest contract, by content."""
    digest = hashlib.sha256()
    for path in [*sorted(CODE_ROOT.glob("*.py")), CODE_ROOT.parent / "inference" / "contract.py"]:
        digest.update(path.name.encode() + b"\0" + hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


class FinishedSlots:
    def __init__(self, path: Path, identity: dict[str, Any]) -> None:
        self.path = Path(path)
        # As it reads back from the file, so equal identities compare equal.
        self.identity = json.loads(json.dumps(identity, default=str))
        self.slots: dict[str, dict[str, Any]] = {}
        try:
            record = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:   # not an error: no run was stopped before it went live
            return
        except (OSError, ValueError) as exc:
            record_failure(_failure_log, "reading the finished slots of the previous training run (every slot is trained)", exc)
            return
        if isinstance(record, dict) and record.get("schema") == SCHEMA and record.get("identity") == self.identity:
            self.slots = dict(record.get("slots") or {})

    def result(self, slot: str) -> dict[str, Any] | None:
        return self.slots.get(slot)

    def add(self, slot: str, result: dict[str, Any]) -> None:
        self.slots[slot] = result
        write_json_atomic(self.path, {"schema": SCHEMA, "identity": self.identity, "slots": self.slots}, durable=True, indent=1)

    def clear(self) -> None:
        """Once the run's slots are decided: the next run trains every slot."""
        self.path.unlink(missing_ok=True)
