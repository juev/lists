"""Check the Rust fixture generator and independent SQLite readback."""

import json
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

cli = Path(sys.argv[1]).resolve(strict=True)
with TemporaryDirectory(prefix="lists-native-") as tmp:
    root = Path(tmp)

    def lists(*args):
        return subprocess.check_output([cli, root, *args], text=True).rstrip("\n")

    title = "Native baseline task"
    notes = "Заметка 🌿"
    task = lists("add", title)
    assert lists("list") == f"inbox\t\t{title}"
    lists("note", task, notes)
    assert json.loads(lists("note", task)) == notes

    uri = (root / "lists.sqlite").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        assert db.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert db.execute("SELECT id, title, notes FROM tasks").fetchall() == [(task, title, notes)]
        value, stamp, dirty = db.execute(
            "SELECT value, stamp, dirty FROM fields WHERE kind = 'task' AND id = ? AND field = 'notes'",
            (task,),
        ).fetchone()
        assert (json.loads(value), bool(stamp), dirty) == (notes, True, 1)

print("PASS: Rust CLI round trip; SQLite integrity, WAL, projection and stamped dirty register")
