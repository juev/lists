"""Check a native local rename and rollback against a Rust-created database."""

import json
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

rust, native = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
with TemporaryDirectory(prefix="lists-native-") as tmp:
    root = Path(tmp)
    file = root / "lists.sqlite"

    def lists(*args):
        return subprocess.check_output([rust, root, *args], text=True).rstrip("\n")

    def rename(title):
        return subprocess.run([native, file, task, title], capture_output=True, text=True, timeout=10)

    def snapshot():
        with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)) as db:
            fields = dict(
                (tuple(row[:3]), tuple(row[3:]))
                for row in db.execute("SELECT kind,id,field,value,stamp,dirty FROM fields")
            )
            tasks = dict((row[0], tuple(row[1:])) for row in db.execute("SELECT * FROM tasks"))
        return fields, tasks

    lists("add", "Keep this task")
    task = lists("add", "Original title")
    key = ("task", task, "title")
    fields, tasks = snapshot()
    assert lists("list") == "inbox\t\tKeep this task\ninbox\t\tOriginal title"
    new = 'Новая задача "🌿"'
    result = rename("\t " + new + "\n")
    assert result.returncode == 0, result.stderr
    assert lists("list") == "inbox\t\tKeep this task\ninbox\t\t" + new
    got_fields, got_tasks = snapshot()
    value, stamp, dirty = got_fields.pop(key)
    assert json.loads(value) == new and stamp > fields.pop(key)[1] and dirty == 1
    assert got_fields == fields
    # Only the target task's title may change (id, list, parent, parent stamp, title).
    wanted = list(tasks[task])
    wanted[3] = new
    tasks[task] = tuple(wanted)
    assert got_tasks == tasks
    after = snapshot()

    with closing(sqlite3.connect(file)) as db:
        db.execute("CREATE TRIGGER deny_title BEFORE UPDATE OF title ON tasks "
                   "BEGIN SELECT RAISE(ABORT, 'projection refused'); END")
    result = rename("Not stored")
    assert result.returncode == 1 and "projection refused" in result.stderr, result.stderr
    assert snapshot() == after

    with closing(sqlite3.connect(file)) as db, db:
        db.execute("UPDATE meta SET value='999' WHERE key='schema_version'")
    result = rename("Wrong schema")
    assert result.returncode == 1 and "unsupported data schema" in result.stderr, result.stderr
    assert snapshot() == after

print("PASS: native rename read by Rust; unrelated rows, projection rollback and schema refusal")
