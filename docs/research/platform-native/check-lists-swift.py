"""Compare the Swift read-only list projection with Rust ``Store.lists``.

The Rust debug example builds a disposable store in a temporary directory with
every sort mode and priority, an archived list, a deleted list, empty and set
colors, Unicode names, a reordered list and counts that leave out done, deleted,
project and child rows. The same database is then read by the standalone Swift
``NativeStore.lists`` and the two projections must be equal field for field.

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


def swift_read(native, file):
    result = run([str(native), str(file)], SWIFT_TIMEOUT)
    assert result.returncode == 0, result.stderr
    return rows(result.stdout)


def swift_read_checked(native, file):
    """A read whose main file and existing WAL must keep their exact bytes."""
    fields = ("main", "wal", "shm")
    before = {"main": digest(file), "wal": sidecar(file, "-wal"), "shm": sidecar(file, "-shm")}
    result = swift_read(native, file)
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


def expect_refusal(native, file, message):
    # A read-only open of a WAL store cannot rely on creating the shared-memory
    # index beside it: macOS answers "unable to open database file" and the read
    # never reaches the schema check. This connection therefore stays open while
    # the reader runs: it owns the -wal/-shm pair, and every byte and row check
    # below still sees the same store the reader opened.
    with closing(sqlite3.connect(str(file))) as db:
        before = snapshot(db)
        before_main = digest(file)
        before_side = sidecar_state(file)
        refused = run([str(native), str(file)], SWIFT_TIMEOUT)
        after_main = digest(file)
        after_side = sidecar_state(file)
        db.rollback()  # end the read snapshot so the rows are read again
        after = snapshot(db)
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
        position = {row["id"]: index for index, row in enumerate(oracle)}

        # One live writer keeps every change below in the WAL and out of main.
        guard = sqlite3.connect(str(file), isolation_level=None)
        try:
            mode = guard.execute("PRAGMA journal_mode").fetchone()[0]
            assert mode == "wal", f"the store is not in WAL mode: {mode}"
            guard.execute("PRAGMA wal_autocheckpoint=0")
            busy, _, _ = guard.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            assert busy == 0, f"the fixture WAL could not be checkpointed: {busy}"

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
        "WAL visibility, id tie-break and log_of; logical data (meta, fields, lists, tasks "
        "with storage classes) and main/WAL bytes unchanged; unsupported schema/derived "
        "version and malformed storage/UTF-8 refused without mutation or partial output; "
        "no database created"
    )


if __name__ == "__main__":
    main()
