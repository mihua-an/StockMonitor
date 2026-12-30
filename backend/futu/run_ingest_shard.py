"""One ingest shard of the Futu provider (service/market/futu/ingest_shard.py). Started by the Futu daemon only."""
from __future__ import annotations

import sys
from pathlib import Path
# A direct `python <this file>` run: every entry script sits two levels below the project root.
_ROOT = str(Path(__file__).resolve().parents[2])
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

if __name__ == "__main__":
    from service.platform.interpreter_guard import refuse_optimized_interpreter

    refuse_optimized_interpreter("futu ingest shard")
    from service.market.futu.ingest_shard import main

    main()
