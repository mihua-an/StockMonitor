"""A broker download into the K-bar store: the one way a provider's downloaded dates reach it (Rust B writes the file)."""
from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

# One product's downloaded segment (at most a month of minutes) into its K-bar file.
KBAR_IMPORT_TIMEOUT_SECONDS = 120


def import_into_kbar_store(kbar_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    """The Rust B run that writes `payload` under the store's own lock, retention and fold (kbar_store.rs): its answer.
    A run that wrote nothing (a damaged file, a lock or write failure) answers ``ok: false`` and is raised here, so no
    provider's download can report the dates as stored."""
    from config.config_revisions import config_root
    from service.platform.native_binaries import run_job

    with tempfile.TemporaryDirectory(prefix="kbar-import-") as folder:
        source = Path(folder) / "days.json"
        source.write_text(json.dumps(payload), encoding="utf-8")
        answer = run_job(["--import-kbars", "--kbar-dir", str(kbar_root), "--retention-config-root", str(config_root()),
                          "--input", str(source)], KBAR_IMPORT_TIMEOUT_SECONDS)
    if answer.get("ok") is not True:
        raise RuntimeError(f"KBAR_IMPORT_FAILED: {answer.get('error')}")
    return answer


def kbar_root() -> Path:
    from service.platform.model_storage_layout import process_kbar_root

    return process_kbar_root()
