"""Builds the small committed index, tests/fixtures/router/index, from tests/fixtures/router/source.json. No network."""
import hashlib
import json
import re
import shutil
import sys
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pyarrow as pa
import pyarrow.parquet as pq

import build_index
import ledger as ledgers

FIXTURES = build_index.ROOT / "tests/fixtures/router"
SCHEMA = pa.schema([(c, pa.bool_() if c == "is_remote" else pa.string()) for c in build_index.COLUMNS])


def seconds(text):
    return int(datetime.fromisoformat(text).timestamp())


def uuid7(text):
    """A version 7 UUID of this time, as the dataset gives each posting when it first holds it."""
    digits = f"{seconds(text) * 1000:012x}7000" + "8" + "0" * 15
    return "-".join(digits[a:b] for a, b in ((0, 8), (8, 12), (12, 16), (16, 20), (20, 32)))


def read_source():
    return json.loads((FIXTURES / "source.json").read_text(encoding="utf-8"))


def write_input(source, folder, rows=None):
    """Writes what router:fetch would leave in `folder`; `rows` replaces the source's own rows. `seen` is written as the uuid."""
    folder.mkdir()
    rows = [{**source["defaults"], **row} for row in (source["rows"] if rows is None else rows)]
    rows = [{"uuid": uuid7(row["seen"]) if "seen" in row else None, **row} for row in rows]
    columns = {name: [row.get(name) for row in rows] for name in SCHEMA.names}
    pq.write_table(pa.table(columns, schema=SCHEMA), folder / "all.parquet")
    for name, lines in (("places", source["census"]["places"]), ("cousub", source["census"]["subdivisions"])):
        with zipfile.ZipFile(folder / f"{name}.zip", "w") as archive:
            archive.writestr(f"{name}.txt", "\n".join(lines) + "\n")
    for name, lines in (("occupations", source["onet"]["occupations"]), ("alternate-titles", source["onet"]["alternate_titles"])):
        (folder / f"onet-{name}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    files = [{"name": p.name, "url": f"https://example.com/{p.name}"} for p in sorted(folder.iterdir())]
    (folder / "input.json").write_text(json.dumps({"files": files}))


def posting_key(title, company, location):
    texts = [" ".join(re.split(r"[ \t\n\v\f\r]+", text)).strip(" ").lower() for text in (title, company, location)]
    return hashlib.sha256("\n".join(texts).encode()).hexdigest()[:16] if all(texts) else None


def write_ledger(source, path):
    entries = sorted(
        (hashlib.sha256(e["url"].encode()).hexdigest(), seconds(e["first_seen"]), seconds(e["first_posted"]),
         seconds(e["last_seen"]), e["date_only"], posting_key(*e["of"]) if "of" in e else None)
        for e in source["ledger"]
    )
    table = pa.table([list(column) for column in zip(*entries)], schema=ledgers.SECONDS)
    ledgers.write(path, table, seconds(source["ledger_began"]), seconds(source["ledger_began"]))


def build_fixture(source, work, rows=None, **options):
    """Builds in `work` and returns the index folder and the build's figures. The site's static files are left out."""
    write_input(source, work / "input", rows)
    write_ledger(source, work / "old.parquet")
    settings = {"ledger": work / "old.parquet", "now": seconds(source["now"]), "min_rows": 1, "static_root": None, **options}
    return work / "index", build_index.build(work / "input", work / "index", work / "new.parquet", **settings)


def main():
    with tempfile.TemporaryDirectory() as work:
        index, figures = build_fixture(read_source(), Path(work))
        shutil.rmtree(FIXTURES / "index", ignore_errors=True)
        shutil.copytree(index, FIXTURES / "index")
    print(json.dumps(figures, indent=1))


if __name__ == "__main__":
    main()
