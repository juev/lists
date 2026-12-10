"""Compare the Swift read-only list reads with Rust ``Store``.

The first claim is the list projection: ``NativeStore.lists`` against
``Store.lists``. The second is the list picker's settings: ``inboxHidden`` and
``defaultListId(lastUsed:)`` against ``Store.inbox_hidden`` and
``Store.default_list_id``. Each picker case starts from a byte copy of the same
fixture, changes only the shared ``settings`` registers (or the derived
``lists`` rows the fallback reads), and both readers see the same store.

The Rust debug example builds a disposable store in a temporary directory with
every sort mode and priority, an archived list, a deleted list, empty and set
colors, Unicode names, a reordered list and counts that leave out done, deleted,
project and child rows. The same database is then read by the standalone Swift
``NativeStore.lists`` and the two projections must be equal field for field.

The third claim is the single-task projection:
``NativeStore.task(id:)`` against ``Store.task(id:)``. A separate disposable
fixture holds all 23 fields of ``TaskItem``: a project whose due and start reach
its children, children whose own start is before and after the project's start,
a project with a start but no due whose undated child must stay undated, a
project under a project (which must not pass dates on), a child whose raw list
register differs from its effective list, an unknown parent, a soft-deleted
task, children of a deleted and of a purged project, sorted tags, an attachment
count that leaves out a removed attachment, a completed task, repeat records
with a live and a broken undo, and a purged and a missing id that must be
refused. Non-zero integers read as true, an unknown priority falls back to
none, malformed repeat text reads as no rule, and every malformed storage class
is a refusal. serde's repeat shape is checked on copies with defaults, explicit
nulls, integer bounds, unknown fields and duplicate or invalid values.

The fourth claim compares every ordered, typed ``TaskItem`` of
``NativeStore.subtasks(parentID:)`` with ``Store.subtasks``. A copy of the task
fixture distinguishes effective from raw parents, ties, deleted/purged children,
and children that are themselves projects, repeat logs or in an archived list.
Swift reads the uncheckpointed WAL; Rust opens a separate SQLite backup.

The fifth claim is ``NativeStore.projects()`` against ``Store.projects``.
It compares ordered, complete rows and a successful empty read, and refuses a
malformed later row without printing a prefix. It uses the same WAL/backup split
as subtasks, with synthetic rows that distinguish the exact effective-state
predicates from filters on raw flags or list existence.

Both sides are compared as parsed JSON, not as text: a ``bool`` is not the
integer ``1``, an integer is not the real ``1.0``, the key order of an object is
immaterial and the row order of the projection is kept. The same strict rule
guards every snapshot of the database taken around a read.

The comparison runs with a separate connection that keeps committed frames in
the WAL, so this is a real WAL read: a name changed there must be visible to
Swift while the main file stays byte-identical, before the change is undone and
the full parity check runs. The same connection covers the remaining predicates
of the list query: a non-zero integer reads as true, a ``log_of`` row that is
otherwise open is left out of the count, and equal ``pos`` values fall back to
the list id.

The logical snapshot holds the full rows of ``meta``, ``fields``, ``lists`` and
``tasks`` (including ``eff_deleted``) together with the SQLite storage class of
every value, read as bytes so invalid UTF-8 TEXT cannot break the check. Other
tables are outside the claims made here and are not part of the snapshot. The
main database file is hashed before and after every read, and so is the WAL
whenever it exists then: a missing sidecar is reported as missing, while the
``-shm`` bytes are printed as a diagnostic only, because a read has to take
read marks there.

Copies with an unsupported schema or derived version, a text column stored as a
blob, invalid UTF-8 text, a text instead of an integer, and a real instead of an
integer must be refused without changing their logical data or main file, and a
path that does not exist must not be created.

The picker settings are JSON at the exact Rust boundary: a value holding
UTF-16LE bytes is not UTF-8 JSON and must not read as a string, while escaped
characters (an escaped list id, or an escaped U+0000) are valid strings. One
fixture adds a live list whose id really contains U+0000, and a second live
list with the bytes before that NUL: escaped JSON must select the exact id,
while a raw NUL at the same byte must be malformed and fall back to the
distinct first list, so a binding that truncates at NUL is caught. The
equal-position case adds a disposable fixture-only index in the opposite id
order and runs both ``ORDER BY pos`` and ``ORDER BY pos, id``, requiring
different exact rows, so a dropped tie-break cannot pass by the table's
storage order. The read wrapper's open mode is checked directly: the reads
must report ``sqlite3_db_readonly`` 1 on a writable file, where a READWRITE
connection reports 0, so the no-mutation checks cannot hide a switched open
mode.

Usage:
    check-lists-swift.py <rust lists-probe> <swift read-lists>
"""

import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path

RUST_TIMEOUT = 60
SWIFT_TIMEOUT = 30

# The tables these claims touch: the reader asks ``meta`` for the schema and
# ``lists``/``tasks`` for the projection, and a native mutator writes
# ``fields``. Every other table is outside the snapshot.
SNAPSHOT_TABLES = ("meta", "fields", "lists", "tasks")
# The single-task read also counts ``task_tags`` and ``attachments`` rows.
TASK_SNAPSHOT_TABLES = SNAPSHOT_TABLES + ("task_tags", "attachments")

TASK_KEYS = {
    "id", "list_id", "parent_id", "parent_title", "title", "notes", "start", "due",
    "priority", "tags", "repeat", "remind", "done", "wont", "deleted", "is_log",
    "is_project", "subtasks_total", "subtasks_done", "attachments", "effective_due",
    "effective_start", "undoable",
}

# name, sort, show_done, default_priority, default_due_today, archived,
# open_count, color, icon -- in the order ``Store.lists`` returns them.
EXPECTED = [
    ("", "manual", False, 0, False, False, 1, "", ""),
    ("zeta", "start", True, 0, False, False, 1, "", "flag"),
    ("Projects 🚀", "due", True, 2, True, False, 2, "#ff0000", "star.fill"),
    ("Личное", "title", False, 3, False, True, 1, "", ""),
    ("Ωmega", "priority", False, 1, True, False, 0, "#00ff00", "bolt"),
]


def rows(text):
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sidecar(file, suffix):
    """A sidecar's bytes, or ``None`` when the sidecar does not exist."""
    path = Path(str(file) + suffix)
    if not path.exists():
        return None
    data = path.read_bytes()
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def sidecar_state(file):
    return {suffix: sidecar(file, suffix) for suffix in ("-wal", "-shm")}


def describe_side(side):
    return "missing" if side is None else f"{side['bytes']} bytes sha256:{side['sha256']}"


def difference(left, right, where="value"):
    """The path to the first structural or type difference, or ``None``.

    ``bool``/``int``/``float`` are distinct JSON types even though Python
    compares ``True == 1 == 1.0``; object key order is immaterial and sequence
    order is kept. This is the only equality used on parsed rows and snapshots.
    """
    if type(left) is not type(right):
        return f"{where}: {type(left).__name__} {left!r} != {type(right).__name__} {right!r}"
    if isinstance(left, dict):
        if set(left) != set(right):
            extra = sorted(set(left) - set(right), key=repr)
            missing = sorted(set(right) - set(left), key=repr)
            return f"{where}: keys differ (extra {extra}, missing {missing})"
        for key in left:
            found = difference(left[key], right[key], f"{where}.{key}")
            if found is not None:
                return found
        return None
    if isinstance(left, (list, tuple)):
        if len(left) != len(right):
            return f"{where}: {len(left)} != {len(right)} items"
        for position, (one, other) in enumerate(zip(left, right)):
            found = difference(one, other, f"{where}[{position}]")
            if found is not None:
                return found
        return None
    if left != left and right != right:
        return None  # two NaNs are the same value for this comparison
    return None if left == right else f"{where}: {left!r} != {right!r}"


def same(left, right):
    return difference(left, right) is None


def assert_same(actual, expected, message):
    found = difference(actual, expected)
    assert found is None, f"{message}: {found}"


def snapshot(db, tables=SNAPSHOT_TABLES):
    """Full rows of ``tables`` with each value's SQLite storage class.

    A table that is absent is recorded as ``None``. TEXT is read as bytes so an
    invalid UTF-8 value is still captured instead of raising in the checker.
    """
    previous = db.text_factory
    try:
        columns_by_table = {
            table: tuple(row[1] for row in db.execute(f'PRAGMA table_info("{table}")'))
            for table in tables
        }
        db.text_factory = bytes
        captured = {}
        for table in tables:
            columns = columns_by_table[table]
            if not columns:
                captured[table] = None
                continue
            projection = ", ".join(f'typeof("{name}"), "{name}"' for name in columns)
            order = ", ".join(str(position) for position in range(1, 2 * len(columns) + 1))
            captured[table] = (
                columns,
                tuple(db.execute(f'SELECT {projection} FROM "{table}" ORDER BY {order}').fetchall()),
            )
        return captured
    finally:
        db.text_factory = previous


def run(command, timeout):
    return subprocess.run(command, capture_output=True, text=True, timeout=timeout)


def copy_database(source, destination):
    with closing(sqlite3.connect(str(source))) as src, closing(sqlite3.connect(str(destination))) as dst:
        src.backup(dst)


def swift_read(native, file, *mode):
    result = run([str(native), str(file), *mode], SWIFT_TIMEOUT)
    assert result.returncode == 0, result.stderr
    return rows(result.stdout)


def swift_read_checked(native, file, *mode):
    """A read whose main file and existing WAL must keep their exact bytes."""
    fields = ("main", "wal", "shm")
    before = {"main": digest(file), "wal": sidecar(file, "-wal"), "shm": sidecar(file, "-shm")}
    result = swift_read(native, file, *mode)
    after = {"main": digest(file), "wal": sidecar(file, "-wal"), "shm": sidecar(file, "-shm")}
    assert_same(
        {key: after[key] for key in ("main", "wal")},
        {key: before[key] for key in ("main", "wal")},
        "the read changed the main file or an existing WAL",
    )
    return result, {key: before[key] for key in fields}, {key: after[key] for key in fields}


def prepare(source, destination, mutate):
    """A copy of the fixture with one mutation flushed out of its WAL."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    copy_database(source, destination)
    with closing(sqlite3.connect(str(destination), isolation_level=None)) as db:
        mutate(db)
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")


def expect_refusal(native, file, message, *mode, tables=SNAPSHOT_TABLES):
    # A read-only open of a WAL store cannot rely on creating the shared-memory
    # index beside it: macOS answers "unable to open database file" and the read
    # never reaches the schema check. This connection therefore stays open while
    # the reader runs: it owns the -wal/-shm pair, and every byte and row check
    # below still sees the same store the reader opened.
    with closing(sqlite3.connect(str(file))) as db:
        before = snapshot(db, tables)
        before_main = digest(file)
        before_side = sidecar_state(file)
        refused = run([str(native), str(file), *mode], SWIFT_TIMEOUT)
        after_main = digest(file)
        after_side = sidecar_state(file)
        db.rollback()  # end the read snapshot so the rows are read again
        after = snapshot(db, tables)
    assert refused.returncode == 1, (refused.returncode, refused.stderr)
    assert message in refused.stderr, refused.stderr
    assert refused.stdout == "", f"a refused read printed a partial row: {refused.stdout!r}"
    if before_side["-wal"] is None:
        # A copy that has no WAL of its own may gain an empty one, but no frame.
        assert after_side["-wal"] is None or after_side["-wal"]["bytes"] == 0, (
            f"the refused read wrote WAL frames: {before_side} -> {after_side}"
        )
    else:
        assert after_side["-wal"] == before_side["-wal"], (
            f"the refused read changed the WAL: {before_side} -> {after_side}"
        )
    assert after_main == before_main, "the refused read changed the main file"
    assert_same(after, before, "the refused read changed logical data")


def rust_selection(rust, folder, lasts):
    """The core's own `inbox_hidden` and `default_list_id` for each last used."""
    return run([str(rust), str(folder), "selection", *lasts], RUST_TIMEOUT)


def put_setting(db, field, value):
    """Writes one shared settings register, keeping the SQLite storage class."""
    db.execute(
        "INSERT INTO fields(kind,id,field,value,stamp,dirty) "
        "VALUES('settings','app',?,?,'000000000001-0000-000000000000',0) "
        "ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value",
        (field, value),
    )


def put_raw_text(db, field, payload):
    """Writes TEXT whose bytes are ``payload``, NUL bytes included.

    ``sqlite3`` binds ``bytes`` as a BLOB, so the cast makes the storage class
    TEXT without the driver interpreting the bytes as UTF-8 for us.
    """
    put_setting(db, field, "")
    db.execute(
        "UPDATE fields SET value = CAST(? AS TEXT) "
        "WHERE kind = 'settings' AND id = 'app' AND field = ?",
        (payload, field),
    )
    kind, size = db.execute(
        "SELECT typeof(value), length(CAST(value AS BLOB)) FROM fields "
        "WHERE kind = 'settings' AND id = 'app' AND field = ?",
        (field,),
    ).fetchone()
    assert kind == "text" and size == len(payload), (kind, size, len(payload))


def json_escaped_first(value):
    """The JSON string of ``value`` with its first character escaped as \\uXXXX."""
    assert value and value.isascii(), value
    assert all(char in "0123456789abcdef-" for char in value), value
    return '"\\u%04x%s"' % (ord(value[0]), value[1:])


def put_list(db, list_id, name, pos):
    """Inserts one live list row with the exact bytes of ``list_id``.

    The picker reads the derived ``lists`` table, so this is the row its
    ``id = ?1`` lookup and its ``ORDER BY pos, id`` fallback see. The id may
    contain U+0000: the checker asserts the stored bytes below so a driver
    that truncated at the NUL could not pass silently.
    """
    db.execute(
        "INSERT INTO lists(id, name, pos, archived, deleted) VALUES (?1, ?2, ?3, 0, 0)",
        (list_id, name, pos),
    )
    stored = db.execute(
        "SELECT typeof(id), length(CAST(id AS BLOB)), hex(id) FROM lists WHERE name = ?1",
        (name,),
    ).fetchone()
    assert stored == ("text", len(list_id.encode("utf-8")), list_id.encode("utf-8").hex().upper()), stored


def selection_case(source, folder, rust, native, name, mutate, lasts):
    """One picker state: the core's answer and Swift's, on the same store."""
    target = folder / name / "lists.sqlite"
    prepare(source, target, mutate)
    oracle = rust_selection(rust, target.parent, lasts)
    assert oracle.returncode == 0, (name, oracle.stderr)
    expected = rows(oracle.stdout)
    assert len(expected) == len(lasts), (name, expected, lasts)
    with closing(sqlite3.connect(str(target))) as db:
        before = snapshot(db)
        found, _, _ = swift_read_checked(native, target, "selection", *lasts)
        db.rollback()
        after = snapshot(db)
    assert_same(found, expected, f"{name}: Swift and Rust disagree on the list picker")
    assert_same(after, before, f"{name}: the read changed logical data")
    return expected


def selection_refusal(source, folder, rust, native, name, mutate, message):
    """A setting the core cannot read as a value: both readers refuse."""
    target = folder / name / "lists.sqlite"
    prepare(source, target, mutate)
    core = rust_selection(rust, target.parent, ["-"])
    assert core.returncode != 0, f"{name}: the core accepted a malformed setting"
    # The list projection does not read the settings: it still succeeds. This
    # connection owns the -wal/-shm pair the read-only reader needs on macOS;
    # a real table read (not ``SELECT 1``) makes the sidecar exist before the
    # positive control runs.
    with closing(sqlite3.connect(str(target))) as db:
        db.execute("SELECT count(*) FROM lists").fetchone()
        assert sidecar(target, "-shm") is not None, "the keeper connection has no -shm"
        swift_read(native, target)
    expect_refusal(native, target, message, "selection", "-")


def rust_task(rust, folder, *ids):
    """The core's own ``Store.task`` for each id, one JSON object per line."""
    return run([str(rust), str(folder), "task", *ids], RUST_TIMEOUT)


def task_row(rust, folder, task_id):
    result = rust_task(rust, folder, task_id)
    assert result.returncode == 0, result.stderr
    found = rows(result.stdout)
    assert len(found) == 1, found
    return found[0]


def task_claim(native, rust, root):
    """The single-task read: ``NativeStore.task`` against ``Store.task``."""
    assert len(TASK_KEYS) == 23, TASK_KEYS
    folder = root / "tasks"
    built = run([str(rust), str(folder), "tasks-fixture"], RUST_TIMEOUT)
    assert built.returncode == 0, built.stderr
    index = json.loads(built.stdout)
    labels = [
        "work", "archive", "p", "inherit", "early_start", "late_start", "own_due",
        "early_due", "promoted", "nested", "nested_child", "done_child", "wont_child", "deleted_child",
        "purged_child", "ordinary", "ordinary_child", "p2", "c0", "dpp", "dpc",
        "sp", "scc", "scs", "full", "done",
        "trashed", "orphan", "probe", "repeat_source", "repeat_log",
        "broken_undo_source", "broken_undo_log",
    ]
    assert set(index) == set(labels), (set(labels) - set(index), set(index) - set(labels))
    assert all(type(index[label]) is str and index[label] for label in labels)
    assert len(set(index[label] for label in labels)) == len(labels), "fixture ids are not unique"

    readable = [
        "p", "inherit", "early_start", "late_start", "own_due", "early_due",
        "promoted", "nested", "nested_child", "done_child", "wont_child", "deleted_child",
        "ordinary", "ordinary_child", "c0", "dpp", "dpc",
        "sp", "scc", "scs", "full", "done", "trashed", "orphan", "probe",
        "repeat_source", "repeat_log", "broken_undo_source", "broken_undo_log",
    ]
    ids = [index[label] for label in readable]
    oracle_run = rust_task(rust, folder, *ids)
    assert oracle_run.returncode == 0, oracle_run.stderr
    oracle = rows(oracle_run.stdout)
    assert len(oracle) == len(ids), (len(oracle), len(ids))
    by = dict(zip(readable, oracle))

    # Every row is all 23 fields with the JSON types the core uses: booleans
    # are not 0/1, counts are not booleans, and an absent value is null.
    for label, row in by.items():
        assert set(row) == TASK_KEYS, (label, set(row) ^ TASK_KEYS)
        for key in ("wont", "deleted", "is_log", "is_project", "undoable"):
            assert type(row[key]) is bool, (label, key, row[key])
        for key in ("priority", "subtasks_total", "subtasks_done", "attachments"):
            assert type(row[key]) is int, (label, key, row[key])
        assert type(row["priority"]) is int and 0 <= row["priority"] <= 3, (label, row["priority"])
        assert type(row["tags"]) is list and all(type(tag) is str for tag in row["tags"]), label
        for key in ("id", "list_id", "title", "notes"):
            assert type(row[key]) is str, (label, key, row[key])
        for key in ("parent_id", "parent_title", "start", "due", "remind", "done",
                    "effective_due", "effective_start"):
            assert row[key] is None or type(row[key]) is str, (label, key, row[key])
        assert row["repeat"] is None or type(row["repeat"]) is dict, (label, row["repeat"])

    # The cases the fixture must really hold, beyond agreeing with Swift.
    wanted = [
        ("p", {"is_project": True, "parent_id": None, "list_id": index["work"],
               "subtasks_total": 8, "subtasks_done": 1, "deleted": False}),
        ("inherit", {"parent_id": index["p"], "start": None, "due": None,
                     "effective_due": "2026-03-10", "effective_start": "2026-03-01"}),
        ("early_start", {"start": "2026-02-20", "effective_due": "2026-03-10",
                         "effective_start": "2026-03-01"}),
        ("late_start", {"start": "2026-03-05", "effective_due": "2026-03-10",
                        "effective_start": "2026-03-05"}),
        ("own_due", {"due": "2026-04-01", "effective_due": "2026-04-01",
                     "effective_start": "2026-03-01"}),
        ("early_due", {"due": "2026-02-01", "effective_due": "2026-02-01",
                       "effective_start": "2026-03-01"}),
        ("promoted", {"parent_id": index["p"], "list_id": index["work"],
                      "effective_due": "2026-03-10", "effective_start": "2026-03-01"}),
        ("nested", {"parent_id": index["p"], "is_project": True, "due": "2026-11-11",
                    "effective_due": "2026-11-11", "effective_start": "2026-11-01"}),
        ("nested_child", {"parent_id": index["nested"], "list_id": index["work"],
                          "due": None, "start": None, "effective_due": None,
                          "effective_start": None}),
        ("done_child", {"wont": False}),
        ("wont_child", {"wont": True}),
        ("deleted_child", {"deleted": True, "parent_id": index["p"]}),
        ("ordinary", {"is_project": False, "parent_id": None,
                      "due": "2026-05-10", "start": "2026-05-01"}),
        ("ordinary_child", {"parent_id": index["ordinary"], "due": None, "start": None,
                            "effective_due": None, "effective_start": None}),
        ("c0", {"parent_id": index["p2"], "list_id": index["archive"],
                "deleted": False, "effective_due": "2026-09-09",
                "effective_start": "2026-09-01"}),
        ("dpp", {"deleted": True, "is_project": True, "effective_due": "2026-10-10",
                 "effective_start": "2026-10-01"}),
        ("dpc", {"parent_id": index["dpp"], "deleted": False, "due": None,
                 "effective_due": "2026-10-10", "effective_start": "2026-10-01"}),
        ("sp", {"is_project": True, "effective_due": None, "effective_start": "2026-06-01"}),
        ("scc", {"start": None, "due": None, "effective_due": None, "effective_start": None}),
        ("scs", {"start": "2026-05-01", "effective_due": None,
                 "effective_start": "2026-06-01"}),
        ("full", {"priority": 3, "tags": ["alpha", "zeta", "ωmega"], "attachments": 2,
                  "subtasks_total": 0, "subtasks_done": 0, "is_log": False,
                  "is_project": False, "deleted": False, "undoable": False,
                  "notes": "line one\nстрока два"}),
        ("done", {"wont": False, "is_log": False, "undoable": False, "repeat": None}),
        ("trashed", {"deleted": True}),
        ("orphan", {"parent_id": None, "parent_title": None, "list_id": index["work"]}),
        ("probe", {"repeat": None}),
        ("repeat_source", {"done": None, "is_log": False, "undoable": False}),
        ("repeat_log", {"is_log": True, "undoable": True, "repeat": None, "parent_id": None}),
        ("broken_undo_source", {"done": None, "is_log": False, "undoable": False}),
        ("broken_undo_log", {"is_log": True, "undoable": False, "repeat": None}),
    ]
    for label, want in wanted:
        assert_same({key: by[label][key] for key in want}, want, f"the oracle row {label} is off")
    assert by["done"]["done"] is not None and type(by["done"]["done"]) is str
    assert by["repeat_log"]["done"] is not None and type(by["repeat_log"]["done"]) is str
    assert by["broken_undo_log"]["done"] is not None
    source = folder / "lists.sqlite"
    with closing(sqlite3.connect(f"{source.as_uri()}?mode=ro", uri=True)) as db:
        # If only the purged predicate is removed, this child enters both counts.
        assert db.execute(
            "SELECT eff_parent, deleted, purged, wont, done IS NOT NULL FROM tasks WHERE id = ?",
            (index["purged_child"],),
        ).fetchone() == (index["p"], 0, 1, 0, 1)
        # The live source matches next_due, but its non-null start alone differs.
        assert db.execute(
            "SELECT o.id, o.purged, o.done, o.due, o.start, "
            "json_extract(f.value, '$.next_due'), json_extract(f.value, '$.next_start') "
            "FROM tasks l JOIN tasks o ON o.id = l.log_of "
            "JOIN fields f ON f.kind = 'task' AND f.id = l.id AND f.field = 'undo' WHERE l.id = ?",
            (index["broken_undo_log"],),
        ).fetchone() == (index["broken_undo_source"], 0, None, "2027-08-04", "2027-08-03",
                         "2027-08-04", "2027-08-02")
    assert_same(
        by["full"]["repeat"],
        {"freq": "monthly", "interval": 2, "weekdays": [1, 7], "monthday": 15,
         "nth": -1, "nth_weekday": 3, "from_done": True, "count": 4,
         "until": "2026-12-31"},
        "the full repeat rule is not the serde shape",
    )
    assert_same(
        by["repeat_source"]["repeat"],
        {"freq": "weekly", "interval": 2, "weekdays": [1, 3], "from_done": False,
         "count": 2, "until": "2026-12-31"},
        "the moved repeat rule is not the serde shape",
    )

    # serde's own reading of the stored repeat text, on copies of the fixture:
    # defaults, explicit nulls, integer bounds, unknown fields and malformed
    # values, with the Rust oracle and Swift compared on the same store.
    daily = {"freq": "daily", "interval": 1, "from_done": False}

    # 160 containers, enough to cross serde_json's ordinary nesting limit;
    # IgnoredAny uses its own stack. Only the leaf varies in each malformed case.
    def with_ignored(leaf):
        return '{"freq":"daily","extra":' + '{"items":[' * 80 + leaf + ']}' * 80 + ',"interval":1}'

    ignored_leaf = r'{"x":"\uD800","x":-1.5e+9999,"more":[true,false,null,{},[]]}'
    repeat_cases = [
        ("absent", None, None),
        ("bad-json", "not json", None),
        ("json-null", "null", None),
        ("required-only", '{"freq":"daily","interval":1}',
         {"freq": "daily", "interval": 1, "from_done": False}),
        ("sequence-defaults", '["daily",1]', daily),
        ("sequence-too-short", '["daily"]', None),
        ("sequence-explicit-defaults", '["daily",1,[],null,null,null,false,null,null]', daily),
        ("sequence-too-long", '["daily",1,[],null,null,null,false,null,null,null]', None),
        ("sequence-trailing-comma", '["daily",1,]', None),
        ("sequence-null-weekdays", '["daily",1,null]', None),
        ("sequence-null-from-done", '["daily",1,[],null,null,null,null]', None),
        ("sequence-full", '["monthly",2,[1,7],15,-1,3,true,4,"2026-12-31"]', by["full"]["repeat"]),
        ("tagged-frequency", '{"freq":{"daily":null},"interval":1}', daily),
        ("tagged-in-sequence", '[{"daily":null},1]', daily),
        ("tagged-wrong-payload", '{"freq":{"daily":{}},"interval":1}', None),
        ("tagged-extra-member", '{"freq":{"daily":null,"weekly":null},"interval":1}', None),
        ("tagged-empty", '{"freq":{},"interval":1}', None),
        ("null-defaults",
         '{"freq":"daily","interval":1,"monthday":null,"nth":null,"nth_weekday":null,'
         '"count":null,"until":null,"from_done":false}',
         {"freq": "daily", "interval": 1, "from_done": False}),
        ("empty-weekdays", '{"freq":"weekly","interval":2,"weekdays":[]}',
         {"freq": "weekly", "interval": 2, "from_done": False}),
        ("weekdays-null", '{"freq":"weekly","interval":2,"weekdays":null}', None),
        ("from-done-null", '{"freq":"daily","interval":1,"from_done":null}', None),
        ("weekdays-values", '{"freq":"weekly","interval":1,"weekdays":[7,1,4294967295,0]}',
         {"freq": "weekly", "interval": 1, "weekdays": [7, 1, 4294967295, 0],
          "from_done": False}),
        ("bounds",
         '{"freq":"monthly","interval":4294967295,"monthday":4294967295,'
         '"nth":-2147483648,"nth_weekday":4294967295,"count":4294967295,'
         '"until":"2026-12-31","from_done":true}',
         {"freq": "monthly", "interval": 4294967295, "monthday": 4294967295,
          "nth": -2147483648, "nth_weekday": 4294967295, "count": 4294967295,
          "until": "2026-12-31", "from_done": True}),
        ("interval-overflow", '{"freq":"daily","interval":4294967296}', None),
        ("interval-zero", '{"freq":"daily","interval":0}', dict(daily, interval=0)),
        ("interval-negative", '{"freq":"daily","interval":-1}', None),
        ("interval-negative-zero", '{"freq":"daily","interval":-0}', None),
        ("interval-real", '{"freq":"daily","interval":1.0}', None),
        ("interval-exponent", '{"freq":"daily","interval":1e0}', None),
        ("nth-underflow", '{"freq":"daily","interval":1,"nth":-2147483649}', None),
        ("nth-negative-zero", '{"freq":"daily","interval":1,"nth":-0}', None),
        ("unknown-freq", '{"freq":"hourly","interval":1}', None),
        ("missing-freq", '{"interval":1}', None),
        ("missing-interval", '{"freq":"daily"}', None),
        ("unknown-field", '{"freq":"daily","interval":1,"extra":{"nested":[true,null,1.5]}}',
         {"freq": "daily", "interval": 1, "from_done": False}),
        ("deep-ignored-simple", with_ignored('{"x":[true,false,null,{},[]]}'), daily),
        ("deep-ignored", with_ignored(ignored_leaf), daily),
        ("deep-ignored-trailing-comma", with_ignored(ignored_leaf[:-1] + ',}'), None),
        ("deep-ignored-bad-escape", with_ignored(ignored_leaf.replace('D800', 'D80Q')), None),
        ("deep-ignored-bad-number", with_ignored(ignored_leaf.replace('e+9999', 'e+')), None),
        ("known-string-surrogate-pair", r'{"freq":"daily","interval":1,"until":"\uD83D\uDE00"}',
         dict(daily, until="😀")),
        ("known-string-lone-surrogate", r'{"freq":"daily","interval":1,"until":"\uD800"}', None),
        ("top-key-lone-surrogate", r'{"freq":"daily","interval":1,"\uD800":null}', None),
        ("escaped-key-and-frequency", r'{"fr\u0065q":{"d\u0061ily":null},"interval":1}', daily),
        ("duplicate-ignored", '{"freq":"daily","extra":1,"extra":2,"interval":1}', daily),
        ("duplicate-freq", '{"freq":"daily","freq":"weekly","interval":1}', None),
        ("duplicate-escaped-optional", r'{"freq":"daily","interval":1,"count":null,"co\u0075nt":1}', None),
        ("trailing-value", '{"freq":"daily","interval":1} null', None),
        ("array", "[1]", None),
    ]
    for name, value, expected_repeat in repeat_cases:
        target = root / "tasks-repeat" / name / "lists.sqlite"
        prepare(
            source,
            target,
            lambda db, value=value: db.execute(
                "UPDATE tasks SET repeat = ? WHERE id = ?", (value, index["probe"])
            ),
        )
        oracle_row = task_row(rust, target.parent, index["probe"])
        assert_same(oracle_row["repeat"], expected_repeat, f"{name}: the oracle's repeat is off")
        with closing(sqlite3.connect(str(target))) as keeper:
            keeper.execute("SELECT count(*) FROM tasks").fetchone()
            found, _, _ = swift_read_checked(native, target, "task", index["probe"])
        assert_same(found, [oracle_row], f"{name}: Swift and Rust disagree on a stored repeat")

    # Storage classes the core never writes are refusals, not coercions; the
    # Rust oracle refuses the same copy before the reader under test runs.
    storage_cases = [
        ("title-blob", "UPDATE tasks SET title = X'41' WHERE id = ?", ("full",), "full",
         "invalid text column"),
        ("title-utf8", "UPDATE tasks SET title = CAST(X'FFFE' AS TEXT) WHERE id = ?", ("full",),
         "full", "invalid UTF-8 text column"),
        ("priority-text", "UPDATE tasks SET priority = 'one' WHERE id = ?", ("full",), "full",
         "invalid integer column"),
        ("priority-real", "UPDATE tasks SET priority = 1.5 WHERE id = ?", ("full",), "full",
         "invalid integer column"),
        ("deleted-real", "UPDATE tasks SET deleted = 1.5 WHERE id = ?", ("done",), "done",
         "invalid integer column"),
        ("start-blob", "UPDATE tasks SET start = X'41' WHERE id = ?", ("full",), "full",
         "invalid text column"),
        ("repeat-blob", "UPDATE tasks SET repeat = X'7B7D' WHERE id = ?", ("full",), "full",
         "invalid text column"),
        ("repeat-utf8", "UPDATE tasks SET repeat = CAST(X'FFFE' AS TEXT) WHERE id = ?",
         ("full",), "full", "invalid UTF-8 text column"),
        ("parent-title-blob", "UPDATE tasks SET title = X'41' WHERE id = ?", ("p",), "inherit",
         "invalid text column"),
        ("effective-due-blob", "UPDATE tasks SET due = X'41' WHERE id = ?", ("inherit",),
         "inherit", "invalid text column"),
    ]
    for name, sql, id_labels, read_label, message in storage_cases:
        target = root / "tasks-bad" / name / "lists.sqlite"
        params = tuple(index[label] for label in id_labels)
        prepare(source, target, lambda db, sql=sql, params=params: db.execute(sql, params))
        core = rust_task(rust, target.parent, index[read_label])
        assert core.returncode != 0, f"{name}: the core accepted malformed storage"
        expect_refusal(native, target, message, "task", index[read_label],
                       tables=TASK_SNAPSHOT_TABLES)

    # The full parity read, on a keeper connection so the read-only WAL open has
    # its shared-memory index: rows, types, main file and WAL must be unchanged.
    with closing(sqlite3.connect(str(source))) as keeper:
        keeper.execute("SELECT count(*) FROM tasks").fetchone()
        assert sidecar(source, "-shm") is not None, "the keeper connection has no -shm"
        before = snapshot(keeper, TASK_SNAPSHOT_TABLES)
        found, before_read, after_read = swift_read_checked(native, source, "task", *ids)
        keeper.rollback()
        after = snapshot(keeper, TASK_SNAPSHOT_TABLES)
    assert_same(found, oracle, "Swift and Rust disagree on the single-task projection")
    assert_same(after, before, "the task read changed logical data")

    # A purged row and an id the store does not hold are refusals, not empty
    # rows: `get_task` filters on `purged`, not on the effective deletion.
    missing = "00000000-0000-4000-8000-000000000000"
    assert missing not in index.values(), "the fixture holds the sentinel id"
    for name, task_id in (("purged", index["p2"]), ("missing", missing)):
        core = rust_task(rust, source.parent, task_id)
        assert core.returncode != 0, f"the core returned a {name} task"
        assert core.stdout == "", f"the core printed a partial row for a {name} task"
        expect_refusal(native, source, "task not found", "task", task_id,
                       tables=TASK_SNAPSHOT_TABLES)

    # Changes kept only in the WAL must be visible to the reader, and the same
    # non-zero/fallback rules hold for this read as for the list rows.
    guard = sqlite3.connect(str(source), isolation_level=None)
    try:
        assert guard.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        guard.execute("PRAGMA wal_autocheckpoint=0")
        busy, _, _ = guard.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        assert busy == 0, f"the task fixture WAL could not be checkpointed: {busy}"
        baseline = snapshot(guard, TASK_SNAPSHOT_TABLES)
        baseline_main = digest(source)

        guard.execute("UPDATE tasks SET title = ? WHERE id = ?", ("WAL task", index["full"]))
        assert digest(source) == baseline_main, "a WAL write reached the main file"
        found, _, _ = swift_read_checked(native, source, "task", index["full"])
        assert_same(found, [dict(by["full"], title="WAL task")],
                    "the WAL-only title is not visible")
        guard.execute("UPDATE tasks SET title = ? WHERE id = ?",
                      (by["full"]["title"], index["full"]))

        guard.execute("UPDATE tasks SET priority = 99 WHERE id = ?", (index["full"],))
        found, _, _ = swift_read_checked(native, source, "task", index["full"])
        assert_same(found, [dict(by["full"], priority=0)], "an unknown priority did not fall back")
        guard.execute("UPDATE tasks SET priority = ? WHERE id = ?",
                      (by["full"]["priority"], index["full"]))

        guard.execute("UPDATE tasks SET wont = 7 WHERE id = ?", (index["done"],))
        found, _, _ = swift_read_checked(native, source, "task", index["done"])
        assert_same(found, [dict(by["done"], wont=True)], "a non-zero integer did not read as true")
        guard.execute("UPDATE tasks SET wont = 0 WHERE id = ?", (index["done"],))

        guard.execute("UPDATE tasks SET deleted = 7 WHERE id = ?", (index["done"],))
        found, _, _ = swift_read_checked(native, source, "task", index["done"])
        assert_same(found, [dict(by["done"], deleted=True)],
                    "a non-zero deleted flag did not read as true")
        guard.execute("UPDATE tasks SET deleted = 0 WHERE id = ?", (index["done"],))

        original_repeat = guard.execute(
            "SELECT repeat FROM tasks WHERE id = ?", (index["repeat_source"],)
        ).fetchone()[0]
        guard.execute("UPDATE tasks SET repeat = 'not json' WHERE id = ?", (index["repeat_source"],))
        found, _, _ = swift_read_checked(native, source, "task", index["repeat_source"])
        assert_same(found, [dict(by["repeat_source"], repeat=None)],
                    "malformed repeat text did not read as no rule")
        guard.execute("UPDATE tasks SET repeat = ? WHERE id = ?",
                      (original_repeat, index["repeat_source"]))

        assert_same(snapshot(guard, TASK_SNAPSHOT_TABLES), baseline,
                    "the targeted task checks did not restore the data")
        assert digest(source) == baseline_main, "a WAL write reached the main file"
    finally:
        guard.close()

    # The last row is malformed; a reader that printed rows as it read them
    # would have written the valid first row before failing.
    target = root / "tasks-partial" / "lists.sqlite"
    prepare(
        source,
        target,
        lambda db: db.execute("UPDATE tasks SET title = X'41' WHERE id = ?", (index["full"],)),
    )
    expect_refusal(native, target, "invalid text column", "task", index["own_due"],
                   index["full"], tables=TASK_SNAPSHOT_TABLES)

    subtasks_claim(native, rust, source, root, index)
    projects_claim(native, rust, source, root)


def rust_task_collection(rust, target, root, before, *mode):
    # Store::open can checkpoint. Give it its own copy of all committed pages,
    # including those that have not reached the Swift fixture's main file.
    with tempfile.TemporaryDirectory(prefix=f"{mode[0]}-rust-", dir=root) as tmp:
        copy = Path(tmp) / "lists.sqlite"
        copy_database(target, copy)
        with closing(sqlite3.connect(str(copy))) as db:
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "the Rust backup snapshot differs")
        core = run([str(rust), tmp, *mode], RUST_TIMEOUT)
        with closing(sqlite3.connect(str(copy))) as db:
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "the oracle changed its fixture rows")
        return core


def subtasks_claim(native, rust, source, root, index):
    """Ordered, full rows from the real subtask reads on matching store contents."""
    folder = root / "subtasks"
    folder.mkdir()
    target = folder / "lists.sqlite"
    copy_database(source, target)
    parent = index["p"]
    full, log = index["full"], index["repeat_log"]
    tie_a, tie_z = "s5-tie-a", "s5-tie-z"
    # A nonempty result for a parent with no row. The spaces, quotes and
    # non-ASCII are literal; a trimmed lookup must not return the same child.
    missing_parent = "  parent's Ω  "
    ordered = [full, tie_a, tie_z, *(index[key] for key in (
        "inherit", "early_start", "late_start", "own_due", "early_due",
        "promoted", "nested", "done_child", "wont_child",
    )), log]
    cases = [
        (parent, ordered),
        (index["ordinary"], [index["ordinary_child"]]),
        (index["dpp"], [index["dpc"]]),
        (index["p2"], [index["c0"]]),
        (missing_parent, [index["probe"]]),
        (missing_parent.strip(), []),
        (index["nested_child"], []),
        ("ghost-parent", []),  # the S4 orphan points here only in its raw parent
        ("", []),
    ]
    with closing(sqlite3.connect(str(target), isolation_level=None)) as db:
        assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        db.execute("PRAGMA wal_autocheckpoint=0")
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
        baseline_main = digest(target)
        # The edge rows below deliberately separate raw from effective state.
        # Rust's normal open leaves them as-is while a sync is incomplete.
        db.execute("INSERT INTO meta VALUES ('tidy_hold', '1')")
        db.execute("UPDATE lists SET archived = 1 WHERE id = ?", (index["work"],))
        db.execute("UPDATE tasks SET eff_parent = ?, eff_list = ? WHERE id IN (?, ?)",
                   (parent, index["work"], full, log))
        db.execute("UPDATE tasks SET eff_parent = ? WHERE id = ?", (missing_parent, index["probe"]))
        db.executemany("INSERT INTO tasks(id, eff_parent, eff_list, title, pos) VALUES (?, ?, ?, ?, '01')",
                       [(key, parent, index["work"], key) for key in (tie_z, tie_a)])
        db.executemany("UPDATE tasks SET pos = ? WHERE id = ?",
                       [(f"{pos:02d}", key) for pos, key in enumerate(ordered) if key not in (tie_a, tie_z)])
        # The tasks table is WITHOUT ROWID. Insertion order alone would not
        # distinguish a missing second sort key; make the pos-only scan differ.
        db.execute("CREATE INDEX subtasks_tie_probe ON tasks(eff_parent, deleted, purged, pos, id DESC)")
        query = ("SELECT id, title FROM tasks WHERE eff_parent = ? AND deleted = 0 AND purged = 0 "
                 "ORDER BY pos")
        assert [key for key, _ in db.execute(query + ", id", (parent,))] == ordered
        assert [key for key, _ in db.execute(query, (parent,))] == [
            full, tie_z, tie_a, *ordered[3:]
        ], "the fixture did not distinguish ORDER BY pos from ORDER BY pos, id"
        parents = "SELECT parent_id, eff_parent FROM tasks WHERE id = ?"
        assert db.execute(parents, (full,)).fetchone() == (None, parent)
        assert db.execute(parents, (index["orphan"],)).fetchone() == ("ghost-parent", None)
        for key, deleted, purged in (("deleted_child", 1, 0), ("purged_child", 0, 1)):
            assert db.execute("SELECT eff_parent, deleted, purged FROM tasks WHERE id = ?",
                              (index[key],)).fetchone() == (parent, deleted, purged)
        assert db.execute("SELECT id FROM tasks WHERE id = ?", (missing_parent,)).fetchone() is None
        wal = sidecar(target, "-wal")
        assert digest(target) == baseline_main and wal is not None and wal["bytes"] > 0
        assert sidecar(target, "-shm") is not None, "the keeper connection has no -shm"

        before = snapshot(db, TASK_SNAPSHOT_TABLES)
        for parent_id, expected_ids in cases:
            core = rust_task_collection(rust, target, root, before, "subtasks", parent_id)
            assert core.returncode == 0, (parent_id, core.stderr)
            oracle = rows(core.stdout)
            assert all(set(row) == TASK_KEYS for row in oracle), (parent_id, oracle)
            assert_same([row["id"] for row in oracle], expected_ids, f"Rust subtasks of {parent_id!r}")
            if parent_id == parent:
                assert oracle[0]["tags"] and oracle[0]["attachments"] == 2 and oracle[0]["repeat"] is not None
                assert oracle[-1]["is_log"] is True and oracle[-1]["undoable"] is True
                assert {row["id"] for row in oracle if row["is_project"]} == {index["nested"]}
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "the Swift fixture rows changed before the read")
            assert digest(target) == baseline_main, "the WAL fixture was checkpointed"
            assert sidecar(target, "-wal") == wal, "the fixture WAL changed before the read"
            found, _, _ = swift_read_checked(native, target, "subtasks", parent_id)
            assert_same(found, oracle, f"Swift and Rust disagree on subtasks of {parent_id!r}")
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "the subtask read changed logical data")

        # Malform the last of several rows; neither command may print a prefix.
        db.execute("UPDATE tasks SET title = X'41' WHERE id = ?", (log,))
        malformed = snapshot(db, TASK_SNAPSHOT_TABLES)
        malformed_wal = sidecar(target, "-wal")
        assert malformed_wal is not None and malformed_wal["bytes"] > wal["bytes"]
        core = rust_task_collection(rust, target, root, malformed, "subtasks", parent)
        assert core.returncode != 0 and core.stdout == "", (core.returncode, core.stdout, core.stderr)
        assert "Invalid column type" in core.stderr, core.stderr
        assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), malformed, "the malformed Swift fixture rows changed")
        assert digest(target) == baseline_main, "the WAL fixture was checkpointed"
        assert sidecar(target, "-wal") == malformed_wal, "the malformed fixture WAL changed before the read"
        expect_refusal(native, target, "invalid text column", "subtasks", parent, tables=TASK_SNAPSHOT_TABLES)


PROJECT_IDS = [
    "s6-inbox", "s6-missing", "s6-first", "s6-a", "s6-z", "s6-wont-only", "s6-purged-only",
    "s6-other-list", "s6-last",
]


def projects_fixture(db):
    def add(task_id, eff_list="inbox", pos="20", **overrides):
        values = {
            "id": task_id, "eff_list": eff_list, "pos": pos, "raw_list": eff_list,
            "raw_parent": None, "eff_parent": None, "project": 1, "done": None,
            "wont": 0, "deleted": 0, "purged": 0, "eff_deleted": 0, "log_of": None,
        }
        values.update(overrides)
        db.execute(
            "INSERT INTO tasks(id, title, eff_list, pos, list_id, parent_id, eff_parent, "
            "project, done, wont, deleted, purged, eff_deleted, log_of) VALUES "
            "(:id, :id, :eff_list, :pos, :raw_list, :raw_parent, :eff_parent, "
            ":project, :done, :wont, :deleted, :purged, :eff_deleted, :log_of)",
            values,
        )

    # Keep these deliberately mismatched raw/effective rows when Rust opens its copy.
    db.execute("INSERT OR REPLACE INTO meta VALUES ('tidy_hold', '1')")
    db.execute("UPDATE tasks SET project = 0 WHERE project != 0")
    db.execute("UPDATE lists SET pos = '99' WHERE id = 'inbox'")
    db.executemany("INSERT INTO lists(id, pos, archived, deleted) VALUES (?, ?, ?, ?)", [
        ("s6-a-list", "10", 0, 0), ("s6-z-list", "10", 2, 1),
        ("s6-0-last-list", "90", 0, 0), ("s6-archive", "05", 1, 1),
    ])
    add("s6-inbox", deleted=1)  # A raw trash flag alone does not exclude the row.
    add("s6-missing", "s6-no-list")  # No matching list: NULL list pos, but still eligible.
    add("s6-z", "s6-a-list")
    add("s6-a", "s6-a-list", raw_list="s6-archive", raw_parent="s6-absent-parent")
    add("s6-first", "s6-a-list", "10", raw_list="inbox")
    add("s6-wont-only", "s6-a-list", "30", wont=1)  # `done IS NULL`, not `wont = 0`.
    add("s6-purged-only", "s6-a-list", "40", purged=1)  # LIVE does not test raw purged.
    add("s6-other-list", "s6-z-list", "00")  # Equal list pos: list id sorts before task pos.
    add("s6-last", "s6-0-last-list")
    add("s6-child", "s6-a-list", eff_parent="s6-a")  # Raw parent is NULL.
    add("s6-child-done", "s6-a-list", eff_parent="s6-a", project=0, done="2026-02-04T09:00")
    add("s6-ordinary", project=0)
    add("s6-project-two", project=2)
    add("s6-done", done="2026-02-04T09:00")
    add("s6-wont-done", done="2026-02-04T09:00", wont=1)
    add("s6-archived", "s6-archive", raw_list="inbox")
    add("s6-log", log_of="s6-a")
    add("s6-effective-deleted", eff_deleted=1)
    add("s6-trash", deleted=1, eff_deleted=1)
    add("s6-purge", purged=1, eff_deleted=1)
    db.execute("UPDATE tasks SET title = 'Project Ω', notes = 'Synthetic notes', start = '2026-02-05', "
               "due = '2026-02-06', priority = 3, repeat = ?, remind = '2026-02-05T09:00' WHERE id = 's6-a'",
               ('{"freq":"weekly","interval":2,"weekdays":[1,5]}',))
    db.executemany("INSERT INTO task_tags VALUES ('s6-a', ?)", [("zeta",), ("alpha",)])
    db.execute("INSERT INTO attachments(id, task_id, deleted) VALUES ('s6-attachment', 's6-a', 0), "
               "('s6-removed-attachment', 's6-a', 1)")
    # Give an ORDER BY without the final id a scan that visits equal positions in reverse id order.
    db.execute("CREATE INDEX projects_tie_probe ON tasks(eff_deleted, log_of, project, done, eff_parent, id DESC)")


def projects_claim(native, rust, source, root):
    folder = root / "projects"
    folder.mkdir()
    target = folder / "lists.sqlite"
    copy_database(source, target)
    with closing(sqlite3.connect(str(target), isolation_level=None)) as db:
        assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        db.execute("PRAGMA wal_autocheckpoint=0")
        assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0)
        baseline_main = digest(target)
        with db:
            db.execute("BEGIN")
            projects_fixture(db)

        def oracle():
            before = snapshot(db, TASK_SNAPSHOT_TABLES)
            wal = sidecar(target, "-wal")
            assert wal is not None and wal["bytes"] > 0, "there are no committed WAL frames"
            assert sidecar(target, "-shm") is not None, "the keeper connection has no -shm"
            core = rust_task_collection(rust, target, root, before, "projects")
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "Rust backup read changed Swift fixture rows")
            assert digest(target) == baseline_main, "the Swift fixture WAL was checkpointed"
            assert sidecar(target, "-wal") == wal, "the Swift fixture WAL changed before the read"
            return core, before

        def compare(expected_ids):
            core, before = oracle()
            assert core.returncode == 0, core.stderr
            expected = rows(core.stdout)
            assert all(set(row) == TASK_KEYS for row in expected), expected
            assert_same([row["id"] for row in expected], expected_ids, "Rust project eligibility/order")
            found, _, _ = swift_read_checked(native, target, "projects")
            assert_same(found, expected, "Swift and Rust disagree on projects")
            assert_same(snapshot(db, TASK_SNAPSHOT_TABLES), before, "the Swift project read changed logical data")
            return expected

        populated = compare(PROJECT_IDS)
        assert_same(populated[PROJECT_IDS.index("s6-a")], {
            "id": "s6-a", "list_id": "s6-a-list", "parent_id": None, "parent_title": None,
            "title": "Project Ω", "notes": "Synthetic notes", "start": "2026-02-05", "due": "2026-02-06",
            "priority": 3, "tags": ["alpha", "zeta"],
            "repeat": {"freq": "weekly", "interval": 2, "weekdays": [1, 5], "from_done": False},
            "remind": "2026-02-05T09:00", "done": None, "wont": False, "deleted": False,
            "is_log": False, "is_project": True, "subtasks_total": 2, "subtasks_done": 1, "attachments": 1,
            "effective_due": "2026-02-06", "effective_start": "2026-02-05", "undoable": False,
        }, "the rich project projection")

        # The preceding read proved that this row comes after valid rows.
        db.execute("UPDATE tasks SET title = X'41' WHERE id = ?", (PROJECT_IDS[-1],))
        core, _ = oracle()
        assert core.returncode != 0 and core.stdout == "", (core.returncode, core.stdout, core.stderr)
        assert "Invalid column type" in core.stderr, core.stderr
        expect_refusal(native, target, "invalid text column", "projects", tables=TASK_SNAPSHOT_TABLES)

        db.execute("UPDATE tasks SET project = 0 WHERE project != 0")
        compare([])


def open_mode_control(native, source, folder):
    """The read wrapper reports READONLY on a writable file.

    A READWRITE connection to the same file reports read-write through the same
    SQLite API, and the reader's own control line opens exactly that, so the
    byte checks are not the only evidence: a silent switch of the open flags
    flips the first line. A delete-journal copy avoids the read-only WAL
    sidecar rules of the hosted macOS runner.
    """
    target = folder / "open-mode" / "lists.sqlite"
    target.parent.mkdir(parents=True)
    copy_database(source, target)
    with closing(sqlite3.connect(str(target))) as db:
        assert db.execute("PRAGMA journal_mode=DELETE").fetchone()[0] == "delete"
        before = snapshot(db)
    before_main = digest(target)
    result = run([str(native), str(target), "open-mode"], SWIFT_TIMEOUT)
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == ["read:read-only", "control:read-write"], result.stdout
    assert digest(target) == before_main, "the open-mode control changed the main file"
    with closing(sqlite3.connect(str(target))) as db:
        assert_same(snapshot(db), before, "the open-mode control changed logical data")


def self_check():
    """Controls for the comparator and the snapshot, run before any store.

    Each pair differs only in a JSON/SQLite type while the printed value and
    the byte length stay the same, which plain ``==`` or a text snapshot would
    miss. The positive controls keep reordered keys and unchanged values equal.
    """
    assert same(
        json.loads('{"a": true, "b": [1, 2.5, null], "c": "Ω"}'),
        json.loads('{"c": "Ω", "b": [1, 2.5, null], "a": true}'),
    ), "key order changed the comparison"
    assert not same(json.loads('{"show_done": true}'), json.loads('{"show_done": 1}')), (
        "a bool and the integer 1 compared equal"
    )
    assert not same(json.loads('{"priority": 1}'), json.loads('{"priority": 1.0}')), (
        "an integer and the real 1 compared equal"
    )
    assert not same(
        json.loads('[{"id": "a"}, {"id": "b"}]'),
        json.loads('[{"id": "b"}, {"id": "a"}]'),
    ), "row order was not kept"
    assert not same(json.loads('[{"id": "a"}]'), json.loads('[{"id": "a"}, {"id": "a"}]')), (
        "a missing row compared equal"
    )
    assert not same(json.loads('{"id": "a"}'), json.loads('{"id": "a", "extra": 1}')), (
        "an extra key compared equal"
    )

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE probe (v)")
        db.execute("INSERT INTO probe VALUES (1)")
        integer = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = '1'")
        text = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = X'31'")
        blob = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = ''")
        empty_text = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = X''")
        empty_blob = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = CAST(X'FFFE' AS TEXT)")
        invalid = snapshot(db, ("probe",))
        db.execute("UPDATE probe SET v = 1")
        restored = snapshot(db, ("probe",))
    assert same(restored, integer), "an unchanged snapshot compared unequal"
    # INTEGER 1, TEXT '1' and BLOB X'31' all print as the byte "1".
    assert not same(integer, text), "INTEGER 1 and TEXT '1' compared equal"
    assert not same(text, blob), "TEXT '1' and BLOB X'31' compared equal"
    assert not same(integer, blob), "INTEGER 1 and BLOB X'31' compared equal"
    assert not same(empty_text, empty_blob), "empty TEXT and empty BLOB compared equal"
    assert invalid["probe"][1][0] == (b"text", b"\xff\xfe"), (
        "an invalid UTF-8 TEXT value was not captured as bytes"
    )
    escaped_probe = "0f3c2a1b-0000-7000-8000-000000000000"
    assert json.loads(json_escaped_first(escaped_probe)) == escaped_probe, (
        "the escaped-id builder does not round-trip"
    )


def main():
    self_check()

    rust, native = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])

    with tempfile.TemporaryDirectory(prefix="lists-native-lists-") as tmp:
        root = Path(tmp)
        file = root / "lists.sqlite"

        fixture = run([str(rust), str(root), "fixture"], RUST_TIMEOUT)
        assert fixture.returncode == 0, fixture.stderr

        oracle_run = run([str(rust), str(root), "lists"], RUST_TIMEOUT)
        assert oracle_run.returncode == 0, oracle_run.stderr
        oracle = rows(oracle_run.stdout)

        # The fixture itself must hold the cases the comparison relies on.
        assert [row["name"] for row in oracle] == [case[0] for case in EXPECTED], oracle
        assert oracle[0]["id"] == "inbox", oracle[0]
        assert all(row["name"] != "Gone" for row in oracle), "the deleted list was returned"
        ids = [row["id"] for row in oracle]
        assert len(ids) == len(set(ids)) and all(ids), ids
        for row, case in zip(oracle, EXPECTED):
            name, sort, show, priority, due, archived, count, color, icon = case
            want = {
                "name": name,
                "sort": sort,
                "show_done": show,
                "default_priority": priority,
                "default_due_today": due,
                "archived": archived,
                "open_count": count,
                "color": color,
                "icon": icon,
            }
            assert set(row) == set(want) | {"id"}, row
            assert_same({key: row[key] for key in want}, want, f"the oracle row {row.get('id')} is off")

        omega = next(row for row in oracle if row["name"] == "Ωmega")
        projects = next(row for row in oracle if row["name"] == "Projects 🚀")
        personal = next(row for row in oracle if row["name"] == "Личное")
        zeta = next(row for row in oracle if row["name"] == "zeta")
        # A live id with U+0000 inside it, and the same bytes without that
        # byte as a separate live list. A binding that stopped at the NUL
        # would find the prefix row and answer with it instead of the exact
        # id; the Rust oracle keeps the whole value, so the two must differ.
        nul_prefix = "nul-prefix"
        nul_id = nul_prefix + "\x00" + "chosen"
        assert "\x00" in nul_id and "\x00" not in nul_prefix, (nul_id, nul_prefix)
        position = {row["id"]: index for index, row in enumerate(oracle)}

        # One live writer keeps every change below in the WAL and out of main.
        guard = sqlite3.connect(str(file), isolation_level=None)
        try:
            mode = guard.execute("PRAGMA journal_mode").fetchone()[0]
            assert mode == "wal", f"the store is not in WAL mode: {mode}"
            guard.execute("PRAGMA wal_autocheckpoint=0")
            busy, _, _ = guard.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            assert busy == 0, f"the fixture WAL could not be checkpointed: {busy}"
            gone = guard.execute("SELECT id FROM lists WHERE name = 'Gone'").fetchone()[0]

            baseline_main = digest(file)
            baseline_logical = snapshot(guard)
            for table in SNAPSHOT_TABLES:
                assert baseline_logical[table] is not None, f"the fixture has no {table} table"
            assert "eff_deleted" in baseline_logical["tasks"][0], "the tasks snapshot lost eff_deleted"

            # A committed, uncheckpointed WAL frame is visible to the reader.
            marker = "WAL-only ✅"
            guard.execute("UPDATE lists SET name = ? WHERE id = 'inbox'", (marker,))
            assert digest(file) == baseline_main, "a WAL write reached the main file"
            assert sidecar(file, "-wal") is not None, "the WAL disappeared before the read"
            visible, _, _ = swift_read_checked(native, file)
            expected = [dict(oracle[0], name=marker)] + oracle[1:]
            assert_same(visible, expected, "the WAL-only name is not visible")
            guard.execute("UPDATE lists SET name = '' WHERE id = 'inbox'")
            assert_same(snapshot(guard), baseline_logical, "the WAL check did not restore the data")

            # rusqlite reads a bool as any non-zero integer.
            guard.execute("UPDATE lists SET show_done = 7 WHERE id = ?", (omega["id"],))
            changed, _, _ = swift_read_checked(native, file)
            expected = [dict(row) for row in oracle]
            expected[position[omega["id"]]] = dict(expected[position[omega["id"]]], show_done=True)
            assert_same(changed, expected, "a non-zero integer did not read as true")
            guard.execute("UPDATE lists SET show_done = 0 WHERE id = ?", (omega["id"],))
            assert_same(snapshot(guard), baseline_logical, "the boolean check did not restore the data")

            # log_of excludes an otherwise open row from the count.
            logged = guard.execute(
                "SELECT t.id FROM tasks t WHERE t.eff_list = ? AND t.eff_parent IS NULL "
                "AND t.done IS NULL AND t.eff_deleted = 0 AND t.log_of IS NULL AND t.project = 0 "
                "ORDER BY t.id LIMIT 1",
                (projects["id"],),
            ).fetchone()[0]
            guard.execute("UPDATE tasks SET log_of = ? WHERE id = ?", (logged, logged))
            changed, _, _ = swift_read_checked(native, file)
            expected = [dict(row) for row in oracle]
            expected[position[projects["id"]]] = dict(
                expected[position[projects["id"]]], open_count=projects["open_count"] - 1
            )
            assert_same(changed, expected, "a log_of row stayed in the count")
            guard.execute("UPDATE tasks SET log_of = NULL WHERE id = ?", (logged,))
            assert_same(snapshot(guard), baseline_logical, "the log_of check did not restore the data")

            # Equal positions fall back to the list id.
            others = [row for row in oracle if row["id"] != "inbox"]
            tied = others[:2]
            positions = {
                row["id"]: guard.execute("SELECT pos FROM lists WHERE id = ?", (row["id"],)).fetchone()[0]
                for row in tied
            }
            guard.execute(
                "UPDATE lists SET pos = ? WHERE id IN (?, ?)",
                (min(positions.values()), tied[0]["id"], tied[1]["id"]),
            )
            expected = [oracle[0]] + sorted(tied, key=lambda row: row["id"]) + others[2:]
            assert_same(swift_read_checked(native, file)[0], expected, "the id tie-break differs")
            for row in tied:
                guard.execute("UPDATE lists SET pos = ? WHERE id = ?", (positions[row["id"]], row["id"]))

            assert_same(snapshot(guard), baseline_logical, "the targeted checks did not restore the data")
            assert digest(file) == baseline_main, "a WAL write reached the main file"

            swift_rows, before_read, after_read = swift_read_checked(native, file)
            assert before_read["wal"] is not None and before_read["wal"]["bytes"] > 0, (
                f"no live WAL around the comparison: {before_read}"
            )
            assert_same(swift_rows, oracle, "Swift and Rust disagree on the list projection")
            assert_same(snapshot(guard), baseline_logical, "the read changed logical data")
            print(
                "evidence: main sha256:%s unchanged; WAL %s before, %s after; "
                "shm %s before, %s after (diagnostic only)"
                % (
                    before_read["main"],
                    describe_side(before_read["wal"]),
                    describe_side(after_read["wal"]),
                    describe_side(before_read["shm"]),
                    describe_side(after_read["shm"]),
                )
            )
        finally:
            guard.close()

        # The list picker: `Store.inbox_hidden` and `Store.default_list_id` on
        # copies of the same fixture. Each case changes only the shared settings
        # registers (or the derived `lists` rows the fallback reads), so both
        # readers see the same store; `-` means no list was used last.
        picker = root / "selection"
        no_last = "-"

        def hidden(value):
            return lambda db: put_setting(db, "inbox_hidden", value)

        def choice(value):
            return lambda db: put_setting(db, "new_task_list", value)

        def both(hidden_value, choice_value):
            def mutate(db):
                put_setting(db, "inbox_hidden", hidden_value)
                put_setting(db, "new_task_list", choice_value)
            return mutate

        def hidden_without_lists(choice_value):
            def mutate(db):
                put_setting(db, "inbox_hidden", "true")
                put_setting(db, "new_task_list", choice_value)
                db.execute("UPDATE lists SET archived = 1 WHERE id != 'inbox'")
            return mutate

        def hidden_utf16(choice_value):
            def mutate(db):
                put_setting(db, "inbox_hidden", "true")
                put_raw_text(db, "new_task_list", choice_value.encode("utf-16-le"))
            return mutate

        def hidden_raw_nul(choice_value):
            def mutate(db):
                put_setting(db, "inbox_hidden", "true")
                put_raw_text(db, "new_task_list", b'"\x00' + choice_value.encode() + b'"')
            return mutate

        def escaped_live_nul():
            """Escaped JSON of the live id that really holds U+0000."""
            def mutate(db):
                put_list(db, nul_prefix, "nul prefix", "y")
                put_list(db, nul_id, "nul chosen", "z")
                put_setting(db, "inbox_hidden", "false")
                put_setting(db, "new_task_list", json.dumps(nul_id))
            return mutate

        def hidden_raw_live_nul():
            """The same id bytes in JSON, with the NUL left raw: malformed."""
            def mutate(db):
                put_list(db, nul_prefix, "nul prefix", "y")
                put_list(db, nul_id, "nul chosen", "z")
                put_setting(db, "inbox_hidden", "true")
                put_raw_text(db, "new_task_list", b'"' + nul_id.encode("utf-8") + b'"')
            return mutate

        def hidden_first(candidate):
            """The candidate sorts first, so removing its filter would select it."""
            def mutate(db):
                put_setting(db, "inbox_hidden", "true")
                put_setting(db, "new_task_list", '"inbox"')
                db.execute("UPDATE lists SET pos = '' WHERE id = ?", (candidate,))
            return mutate

        def hidden_pos_tie():
            def mutate(db):
                put_setting(db, "inbox_hidden", "true")
                put_setting(db, "new_task_list", '"inbox"')
                db.execute(
                    "UPDATE lists SET pos = '' "
                    "WHERE deleted = 0 AND archived = 0 AND id != 'inbox'"
                )
                # Fixture-only, in the disposable copy: a covering index in
                # the opposite id order. `ORDER BY pos` can scan it and
                # returns the greatest id; `ORDER BY pos, id` has to sort the
                # last term and returns the least. Without this the WITHOUT
                # ROWID table is already in id order, so dropping the
                # tie-break would still look right. The checker runs both
                # queries and requires different exact rows, instead of
                # trusting the plan.
                db.execute(
                    "CREATE INDEX picker_pos_tie_probe "
                    "ON lists(pos ASC, id DESC, deleted, archived)"
                )
            return mutate

        def invalid_text(field):
            def mutate(db):
                put_setting(db, field, "true")
                db.execute(
                    "UPDATE fields SET value = CAST(X'FFFE' AS TEXT) "
                    "WHERE kind = 'settings' AND id = 'app' AND field = ?",
                    (field,),
                )
            return mutate

        selection_cases = [
            # R121 visibility: only the JSON literal `true` hides Inbox.
            ("absent", lambda db: None, [no_last]),
            ("hidden-true", hidden("true"), [no_last]),
            ("hidden-false", hidden("false"), [no_last]),
            ("hidden-number", hidden("1"), [no_last]),
            ("hidden-string", hidden('"true"'), [no_last]),
            ("hidden-null", hidden("null"), [no_last]),
            ("hidden-invalid-json", hidden("not json"), [no_last]),
            ("hidden-empty", hidden(""), [no_last]),
            # R40 selection while Inbox is shown: the chosen list, `last`, or Inbox.
            ("choice-inbox", choice('"inbox"'), [no_last]),
            ("choice-empty", choice('""'), [no_last]),
            ("choice-number", choice("42"), [no_last]),
            ("choice-null", choice("null"), [no_last]),
            ("choice-missing", choice('"nope"'), [no_last]),
            ("choice-list", choice(json.dumps(projects["id"])), [no_last]),
            ("choice-archived", choice(json.dumps(personal["id"])), [no_last]),
            ("choice-deleted", choice(json.dumps(gone)), [no_last]),
            # A valid id with a character written as a JSON escape must still
            # select that non-default list, not fall back to Inbox.
            ("choice-escaped-list", choice(json_escaped_first(projects["id"])), [no_last]),
            # The core parses UTF-8 JSON only: UTF-16LE bytes and a raw NUL are
            # malformed, while an escaped U+0000 is a valid (non-list) string.
            ("hidden-choice-utf16le-list", hidden_utf16(json.dumps(projects["id"])), [no_last]),
            ("hidden-choice-raw-nul-list", hidden_raw_nul(projects["id"]), [no_last]),
            ("hidden-choice-escaped-nul", both("true", '"\\u0000"'), [no_last]),
            # The live id itself holds U+0000. Its escaped JSON selects that
            # exact id (and a truncated binding would hit the prefix list);
            # the same bytes with a raw NUL are malformed JSON and fall back
            # to zeta, which is neither list.
            ("choice-escaped-live-nul", escaped_live_nul(), [no_last]),
            ("hidden-choice-raw-live-nul", hidden_raw_live_nul(), [no_last]),
            ("last-shown", choice('"last"'),
             [no_last, projects["id"], personal["id"], gone, "inbox", "nope"]),
            # Hidden Inbox is not a candidate; the fallback is the first live list.
            ("hidden-choice-inbox", both("true", '"inbox"'), [no_last]),
            ("hidden-choice-list", both("true", json.dumps(projects["id"])), [no_last]),
            ("hidden-choice-archived", both("true", json.dumps(personal["id"])), [no_last]),
            ("hidden-last", both("true", '"last"'),
             [no_last, projects["id"], personal["id"], gone, "inbox"]),
            ("hidden-no-list", hidden_without_lists('"inbox"'), [no_last]),
            # The fallback's filters are load-bearing: each candidate sorts
            # first and would win if its deleted/archived filter were removed.
            ("hidden-first-deleted", hidden_first(gone), [no_last]),
            ("hidden-first-archived", hidden_first(personal["id"]), [no_last]),
            # Equal positions must tie-break on the id in the picker fallback,
            # not only in the list projection's query.
            ("hidden-pos-tie", hidden_pos_tie(), [no_last]),
        ]
        selection_refusals = [
            ("hidden-blob", hidden(b"true"), "invalid text column"),
            ("hidden-invalid-utf8", invalid_text("inbox_hidden"), "invalid UTF-8 text column"),
            ("choice-blob", choice(b'"inbox"'), "invalid text column"),
            ("choice-invalid-utf8", invalid_text("new_task_list"), "invalid UTF-8 text column"),
        ]
        picker_expected = {}
        for name, mutate, lasts in selection_cases:
            picker_expected[name] = selection_case(file, picker, rust, native, name, mutate, lasts)
        for name, mutate, message in selection_refusals:
            selection_refusal(file, picker, rust, native, name, mutate, message)

        # The oracle must show the intended rule, not only agree with Swift.
        assert picker_expected["absent"][0] == {
            "inbox_hidden": False, "last_used": None, "default_list_id": "inbox"}
        assert picker_expected["hidden-true"][0] == {
            "inbox_hidden": True, "last_used": None, "default_list_id": zeta["id"]}
        assert picker_expected["hidden-number"][0]["inbox_hidden"] is False
        assert picker_expected["choice-archived"][0]["default_list_id"] == "inbox"
        assert picker_expected["choice-deleted"][0]["default_list_id"] == "inbox"
        assert picker_expected["last-shown"][1]["default_list_id"] == projects["id"]
        assert picker_expected["last-shown"][2]["default_list_id"] == "inbox"
        assert picker_expected["hidden-last"][1]["default_list_id"] == projects["id"]
        assert picker_expected["hidden-last"][2]["default_list_id"] == zeta["id"]
        assert picker_expected["hidden-last"][4]["default_list_id"] == zeta["id"]
        assert picker_expected["hidden-no-list"][0]["default_list_id"] == "inbox"
        assert picker_expected["choice-escaped-list"][0]["default_list_id"] == projects["id"]
        # UTF-16LE and a raw NUL are malformed JSON here; an escaped U+0000 is a
        # valid non-list string. With Inbox hidden the expected answer is the
        # first live list, not the list a UTF-16 guess would decode or Inbox.
        assert picker_expected["hidden-choice-utf16le-list"][0]["default_list_id"] == zeta["id"]
        assert picker_expected["hidden-choice-raw-nul-list"][0]["default_list_id"] == zeta["id"]
        assert picker_expected["hidden-choice-escaped-nul"][0]["default_list_id"] == zeta["id"]
        # The exact live id, not its prefix and not a fallback: escaped JSON
        # decodes U+0000 to a real NUL byte and the `lists` lookup keeps it.
        assert picker_expected["choice-escaped-live-nul"][0]["default_list_id"] == nul_id
        # A raw NUL in the same JSON is malformed, so the hidden-Inbox
        # fallback is zeta, distinct from both the exact id and its prefix.
        assert picker_expected["hidden-choice-raw-live-nul"][0]["default_list_id"] == zeta["id"]
        assert zeta["id"] not in (nul_id, nul_prefix, "inbox"), zeta["id"]
        assert picker_expected["hidden-first-deleted"][0]["default_list_id"] == zeta["id"]
        assert picker_expected["hidden-first-archived"][0]["default_list_id"] == zeta["id"]
        live_ids = [row["id"] for row in oracle if row["id"] != "inbox" and not row["archived"]]
        assert picker_expected["hidden-pos-tie"][0]["default_list_id"] == min(live_ids)

        # Bytes, not only the parsed answer: the live id holds a real U+0000,
        # its escaped setting holds the backslash-u escape, and the raw-NUL
        # copy holds the byte itself. The prefix row is live and distinct, so
        # a binding that stopped at the NUL would answer with the prefix and
        # disagree with the Rust oracle.
        escaped_copy = picker / "choice-escaped-live-nul" / "lists.sqlite"
        with closing(sqlite3.connect(str(escaped_copy))) as db:
            stored = db.execute(
                "SELECT typeof(id), length(CAST(id AS BLOB)), hex(id) FROM lists "
                "WHERE name = 'nul chosen'"
            ).fetchone()
            exact = db.execute(
                "SELECT count(*) FROM lists WHERE id = ?1 AND deleted = 0 AND archived = 0",
                (nul_id,),
            ).fetchone()[0]
            prefix = db.execute(
                "SELECT count(*) FROM lists WHERE id = ?1 AND deleted = 0 AND archived = 0",
                (nul_prefix,),
            ).fetchone()[0]
            escaped = db.execute(
                "SELECT typeof(value), length(CAST(value AS BLOB)), hex(value) "
                "FROM fields WHERE kind = 'settings' AND id = 'app' AND field = 'new_task_list'"
            ).fetchone()
        wanted_escaped = json.dumps(nul_id).encode("utf-8")
        assert stored == ("text", len(nul_id.encode("utf-8")), nul_id.encode("utf-8").hex().upper()), stored
        assert exact == 1 and prefix == 1, (exact, prefix)
        assert escaped == ("text", len(wanted_escaped), wanted_escaped.hex().upper()), escaped
        assert b"\x00" not in wanted_escaped, wanted_escaped

        raw_copy = picker / "hidden-choice-raw-live-nul" / "lists.sqlite"
        with closing(sqlite3.connect(str(raw_copy))) as db:
            raw = db.execute(
                "SELECT typeof(value), length(CAST(value AS BLOB)), hex(value) "
                "FROM fields WHERE kind = 'settings' AND id = 'app' AND field = 'new_task_list'"
            ).fetchone()
        wanted_raw = b'"' + nul_id.encode("utf-8") + b'"'
        assert raw == ("text", len(wanted_raw), wanted_raw.hex().upper()), raw
        assert b"\x00" in wanted_raw

        # The fallback filters are load-bearing, not merely present: the
        # candidate each case moves first would be selected without its filter.
        def first_list(path, deleted=True, archived=True):
            query = "SELECT id FROM lists WHERE id != 'inbox'"
            if deleted:
                query += " AND deleted = 0"
            if archived:
                query += " AND archived = 0"
            query += " ORDER BY pos, id LIMIT 1"
            with closing(sqlite3.connect(str(path))) as db:
                return db.execute(query).fetchone()[0]

        deleted_copy = picker / "hidden-first-deleted" / "lists.sqlite"
        assert first_list(deleted_copy) == zeta["id"]
        assert first_list(deleted_copy, deleted=False) == gone, (
            "the deleted fallback candidate does not win without its filter"
        )
        archived_copy = picker / "hidden-first-archived" / "lists.sqlite"
        assert first_list(archived_copy) == zeta["id"]
        assert first_list(archived_copy, archived=False) == personal["id"], (
            "the archived fallback candidate does not win without its filter"
        )
        tie_copy = picker / "hidden-pos-tie" / "lists.sqlite"
        with closing(sqlite3.connect(str(tie_copy))) as db:
            tied = [row[0] for row in db.execute(
                "SELECT id FROM lists WHERE deleted = 0 AND archived = 0 AND id != 'inbox'")]
            positions = {db.execute("SELECT pos FROM lists WHERE id = ?", (one,)).fetchone()[0]
                         for one in tied}
            wanted = db.execute(
                "SELECT id FROM lists WHERE deleted = 0 AND archived = 0 AND id != 'inbox' "
                "ORDER BY pos, id LIMIT 1"
            ).fetchone()[0]
            control = db.execute(
                "SELECT id FROM lists WHERE deleted = 0 AND archived = 0 AND id != 'inbox' "
                "ORDER BY pos LIMIT 1"
            ).fetchone()[0]
        assert len(tied) >= 2 and positions == {""}, (tied, positions)
        assert wanted == min(tied), (wanted, tied)
        assert control in tied and control != wanted, (
            "the pos-tie fixture does not discriminate: ORDER BY pos returns "
            f"{control!r}, ORDER BY pos, id returns {wanted!r} on {tied!r}"
        )

        open_mode_control(native, file, root / "controls")

        # The single-task, subtask and projects projections and their Rust oracles.
        task_claim(native, rust, root)

        # An unsupported schema or derived version is refused before any row is
        # read, and the file is left as it was.
        for name, key in [("bad-schema", "schema_version"), ("bad-derived", "derived_version")]:
            target = root / name / "lists.sqlite"
            prepare(
                file,
                target,
                lambda db, key=key: db.execute("UPDATE meta SET value = '999' WHERE key = ?", (key,)),
            )
            expect_refusal(native, target, "unsupported data schema")

        # Storage classes the core never writes are refusals, not coercions.
        target = root / "bad-storage" / "lists.sqlite"
        prepare(
            file,
            target,
            lambda db: db.execute("UPDATE lists SET name = X'41' WHERE id = ?", (projects["id"],)),
        )
        expect_refusal(native, target, "invalid text column")

        # The last row is malformed, so a partial projection would have printed
        # the earlier rows before failing.
        target = root / "bad-utf8" / "lists.sqlite"
        prepare(
            file,
            target,
            lambda db: db.execute("UPDATE lists SET name = CAST(X'FFFE' AS TEXT) WHERE id = ?", (omega["id"],)),
        )
        expect_refusal(native, target, "invalid UTF-8 text column")

        target = root / "bad-bool" / "lists.sqlite"
        prepare(
            file,
            target,
            lambda db: db.execute("UPDATE lists SET show_done = 'yes' WHERE id = ?", (omega["id"],)),
        )
        expect_refusal(native, target, "invalid integer column")

        target = root / "bad-priority" / "lists.sqlite"
        prepare(
            file,
            target,
            lambda db: db.execute("UPDATE lists SET default_priority = 1.5 WHERE id = ?", (projects["id"],)),
        )
        expect_refusal(native, target, "invalid integer column")

        # A missing database under an existing parent is not created.
        parent = root / "missing"
        parent.mkdir()
        missing = parent / "lists.sqlite"
        absent = run([str(native), str(missing)], SWIFT_TIMEOUT)
        assert absent.returncode == 1, (absent.returncode, absent.stderr)
        assert not missing.exists(), "the reader created a database"
        assert list(parent.iterdir()) == [], f"the reader left files behind: {list(parent.iterdir())}"

    print(
        "PASS: Swift read-only lists equal Rust Store.lists (order, archived, deleted, "
        "Unicode, every sort/priority, counts) on a WAL store, including uncheckpointed "
        "WAL visibility, id tie-break and log_of; the list picker's inboxHidden and "
        "defaultListId(lastUsed:) equal Store.inbox_hidden and Store.default_list_id for "
        "visibility, selection and fallback cases (UTF-16LE and raw NUL read as malformed "
        "JSON, an escaped id and an escaped U+0000 as strings, a live id with an embedded "
        "U+0000 is selected exactly while the same bytes with a raw NUL fall back to the "
        "distinct first list, and the prefix row makes a NUL-truncating bind visible; "
        "deleted/archived fallback candidates would win without their filters; a "
        "fixture-only opposite-id index makes equal positions return different exact rows "
        "for ORDER BY pos and ORDER BY pos, id), "
        "and both refuse a settings value that is not UTF-8 TEXT; the reads report a "
        "read-only SQLite connection while the control reports read-write; every picker read "
        "was checked for unchanged logical data and main/WAL bytes; the projection's logical "
        "data (meta, fields, lists, tasks with storage classes) and main/WAL bytes unchanged; "
        "unsupported schema/derived version and malformed storage/UTF-8 refused without "
        "mutation or partial output; no database created; the single task read equals "
        "Rust Store.task on all 23 typed fields for visible, trashed, deleted/purged "
        "parent, project and non-project dates (R125 start directions and the start-only "
        "project gate), sorted tags, attachment/subtask counts, repeat/log/undoable "
        "differences, unknown priority fallback, non-zero booleans and malformed repeat "
        "text; serde repeat defaults, explicit nulls, u32/i32 bounds, unknown fields and "
        "invalid/duplicate values match the oracle; purged and missing ids are refused, "
        "malformed storage classes are refused with unchanged rows/main/WAL and no partial "
        "output; the task read reports unchanged logical data and main/WAL bytes; "
        "Swift subtasks equal Rust Store.subtasks on all 23 typed fields in pos/id order, "
        "with raw/effective parents, deleted/purged exclusion, project/log/archived inclusion, "
        "empty and literal parent lookups; unchanged logical data and main/WAL bytes, "
        "and no partial output when a later subtask is malformed"
    )


if __name__ == "__main__":
    main()
