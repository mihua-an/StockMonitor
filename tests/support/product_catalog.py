"""A product catalog over two small security masters, for the tests that write a master and read the catalog."""
from __future__ import annotations

import os
import time
from pathlib import Path

MASTER_HEADER = "code,name,market,type,source,updated_at\n"


def write_master(path: Path, rows: str, stamp: str = "2026-10-20 08:05:04", *, before_catalog: bool = False) -> None:
    path.write_text(MASTER_HEADER + "".join(f"{row},{stamp}\n" for row in rows.splitlines()), encoding="utf-8")
    # An initial master is an hour older than the catalog built from it, however long the build takes; a later write
    # keeps its real time: newer than the catalog built before it, older than one rebuilt from it.
    if before_catalog:
        moment = time.time() - 3600
        os.utime(path, (moment, moment))


def catalog_of(tmp_path: Path):
    from service.market.projection.product_catalog_service import ProductCatalogService

    shioaji, futu = tmp_path / "shioaji.csv", tmp_path / "futu.csv"
    write_master(shioaji, "2330,台積電,tse,stock,shioaji", before_catalog=True)
    write_master(futu, "US.AAPL,Apple,us,stock,futu", before_catalog=True)
    catalog_file = tmp_path / "catalog.parquet"
    service = ProductCatalogService(catalog_file, shioaji_master_file=shioaji, futu_master_file=futu)
    assert service.ensure_current()["rebuilt"] is True
    return service, shioaji, futu, catalog_file
