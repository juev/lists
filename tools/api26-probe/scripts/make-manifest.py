#!/usr/bin/env python3
"""Copy the Rust-written fixtures into the probe APK's assets and describe them.

    make-manifest.py <fixtures dir> <assets dir>

The fixtures come from `cargo run --example api26_fixtures`, so the schema and the
rows are the Rust store's. This script only copies the bytes, records every file's
length and sha256, and reads the logical facts on throwaway copies of each case: the
published fixture is never opened, so nothing here can checkpoint or repair it.

Order is part of the contract: the complete source tree is validated (a real directory
with exactly the four cases and exactly their contract files) *before* the output path
is touched, and the output path is created only when it is absent or empty. Nothing is
deleted or reused, so a stale or unexpected entry is a refusal rather than a destructive
cleanup. SQLite is opened only on the throwaway copies of already-validated regular
files.

It also proves the fixture identities the gate depends on: B is A plus exactly one
extra task whose only copy is the WAL (`lists.sqlite` is byte-identical to A), C holds
A's tasks, D is byte-identical to B, and A/C carry the header pair each case claims.
The probe APK verifies every extracted file against `manifest.json`; check-results.py
compares the device's readback with these facts and with the named WAL-only task.
"""

import hashlib
import json
import shutil
import sqlite3
import stat
import sys
import tempfile
from pathlib import Path

CASES = {
    "A": ("wal_at_rest", "WAL store at rest: main file only, header 2/2, writable app-private dir", False),
    "B": ("wal_crash_no_shm", "committed uncheckpointed WAL copied without the writer's -shm", False),
    "C": ("legacy_rollback", "the same 2/5 rows in a clean rollback journal, header 1/1", False),
    "D": ("restricted_wal_crash", "exact B bytes measured in a non-writable directory", True),
}
FILES = {"A": ["lists.sqlite"], "B": ["lists.sqlite", "lists.sqlite-wal"],
         "C": ["lists.sqlite"], "D": ["lists.sqlite", "lists.sqlite-wal"]}
TITLE = "API26 Activity rename"
NOW_MILLIS = 1800000000000


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def lstat_kind(path):
    try:
        mode = path.lstat().st_mode
    except OSError:
        return "missing"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "dir"
    if stat.S_ISLNK(mode):
        return "symlink"
    return "other"


def regular_file(path):
    """A no-follow type gate: never copy or hash through a symlink or another entry."""
    return lstat_kind(path) == "file"


def require_regular(path, label):
    if not regular_file(path):
        raise SystemExit(f"fixtures: {label} is a {lstat_kind(path)}, not a regular file")
    return path


def header(path):
    data = path.read_bytes()
    if len(data) < 100 or not data.startswith(b"SQLite format 3\0"):
        raise SystemExit(f"{path}: not a SQLite database")
    return data[18], data[19]


def validate_sources(fixtures):
    """Validate the complete input before the output path is created or replaced."""
    if lstat_kind(fixtures) != "dir":
        raise SystemExit(f"fixtures: {fixtures} is a {lstat_kind(fixtures)}, not a directory")
    try:
        present = {path.name for path in fixtures.iterdir()}
    except OSError as exc:
        raise SystemExit(f"fixtures: cannot list {fixtures}: {type(exc).__name__}: {exc}")
    if present != set(CASES):
        raise SystemExit(f"fixtures: {fixtures} holds {sorted(present)}, "
                         f"not exactly {sorted(CASES)}")
    for case in CASES:
        case_dir = fixtures / case
        if lstat_kind(case_dir) != "dir":
            raise SystemExit(f"fixtures: case {case} is a {lstat_kind(case_dir)}, not a directory")
        try:
            entries = {path.name for path in case_dir.iterdir()}
        except OSError as exc:
            raise SystemExit(f"fixtures: cannot list case {case}: {type(exc).__name__}: {exc}")
        expected = set(FILES[case])
        if entries != expected:
            raise SystemExit(f"fixtures: case {case} holds {sorted(entries)}, "
                             f"not exactly {sorted(expected)}")
        for name in FILES[case]:
            require_regular(case_dir / name, f"{case}/{name}")


def facts(src, case, target_id):
    with tempfile.TemporaryDirectory(prefix=f"facts-{case}-") as tmp:
        root = Path(tmp, case)
        root.mkdir(mode=0o700)
        for name in FILES[case]:
            source = require_regular(src / case / name, f"{case}/{name}")
            shutil.copyfile(source, root / name)
            (root / name).chmod(0o600)
        db = sqlite3.connect(str(root / "lists.sqlite"))
        try:
            def one(sql):
                row = db.execute(sql).fetchone()
                return None if row is None else row[0]

            meta = dict(db.execute("SELECT key, value FROM meta"))
            tasks = [[row[0], row[1]] for row in db.execute("SELECT id, title FROM tasks ORDER BY id")]
            field = db.execute(
                "SELECT value, stamp FROM fields WHERE kind='task' AND id=? AND field='title'",
                (target_id,),
            ).fetchone()
            return {
                "schema_version": meta.get("schema_version"),
                "derived_version": meta.get("derived_version"),
                "device": meta.get("device"),
                "last_stamp": one("SELECT max(stamp) FROM fields"),
                "meta_wal_probe": meta.get("wal_probe"),
                "fields_count": one("SELECT count(*) FROM fields"),
                "tasks_count": one("SELECT count(*) FROM tasks"),
                "lists_count": one("SELECT count(*) FROM lists"),
                "tasks": tasks,
                "title_field": list(field) if field else None,
                "integrity": one("PRAGMA integrity_check"),
                "journal_mode": one("PRAGMA journal_mode"),
            }
        finally:
            db.close()


def prepare_assets(assets):
    """Creates a fresh owned output; an existing non-empty path is a refusal, not reused.

    A symlink, a non-directory or any existing entry is refused. This script never
    deletes an existing tree, so a stale output cannot be mistaken for this run's bytes.
    """
    try:
        mode = assets.lstat().st_mode
    except FileNotFoundError:
        assets.mkdir(parents=True)
        return
    except OSError as exc:
        raise SystemExit(f"fixtures: cannot inspect {assets}: {type(exc).__name__}: {exc}")
    if not stat.S_ISDIR(mode):
        raise SystemExit(f"fixtures: output {assets} is not a real directory; "
                         "refusing to replace it")
    try:
        present = {path.name for path in assets.iterdir()}
    except OSError as exc:
        raise SystemExit(f"fixtures: cannot list {assets}: {type(exc).__name__}: {exc}")
    if present:
        raise SystemExit(f"fixtures: output {assets} already holds {sorted(present)}; "
                         "refusing to reuse or delete it")


def main():
    fixtures = Path(sys.argv[1])
    assets = Path(sys.argv[2])
    validate_sources(fixtures)

    published = {case: {name: sha256(fixtures / case / name) for name in FILES[case]}
                 for case in CASES}
    for name in FILES["B"]:
        if published["D"][name] != published["B"][name]:
            raise SystemExit("fixtures: D is not byte-identical to B")
    if published["B"]["lists.sqlite"] != published["A"]["lists.sqlite"]:
        raise SystemExit("fixtures: B main differs from A, so its task is not only in the WAL")
    if header(require_regular(fixtures / "A" / "lists.sqlite", "A/lists.sqlite")) != (2, 2):
        raise SystemExit("fixtures: case A is not a WAL header 2/2")
    if header(require_regular(fixtures / "C" / "lists.sqlite", "C/lists.sqlite")) != (1, 1):
        raise SystemExit("fixtures: case C is not a rollback-journal header 1/1")

    a_before = facts(fixtures, "A", None)
    if len(a_before["tasks"]) != 1:
        raise SystemExit(f"fixtures: A holds {len(a_before['tasks'])} tasks, expected exactly one")
    target_id = a_before["tasks"][0][0]

    b_before = facts(fixtures, "B", target_id)
    a_ids = {task[0] for task in a_before["tasks"]}
    wal_only = [task for task in b_before["tasks"] if task[0] not in a_ids]
    if len(b_before["tasks"]) != 2 or len(wal_only) != 1:
        raise SystemExit(f"fixtures: B holds {b_before['tasks']}, expected A plus one WAL task")
    if [task for task in b_before["tasks"] if task in a_before["tasks"]] != a_before["tasks"]:
        raise SystemExit("fixtures: B changed or reordered one of A's tasks")
    c_before = facts(fixtures, "C", target_id)
    if c_before["tasks"] != a_before["tasks"]:
        raise SystemExit("fixtures: C does not hold exactly A's tasks")
    d_before = facts(fixtures, "D", target_id)
    if d_before["tasks"] != b_before["tasks"]:
        raise SystemExit("fixtures: D does not hold exactly B's tasks")

    manifest = {
        "target_id": target_id,
        "rename_title": TITLE,
        "now_millis": NOW_MILLIS,
        "wal_only_task": wal_only[0],
        "cases": {},
    }
    for case, (label, purpose, restricted) in CASES.items():
        files = {}
        for name in FILES[case]:
            source = require_regular(fixtures / case / name, f"{case}/{name}")
            entry = {"len": source.stat().st_size, "sha256": published[case][name]}
            if name == "lists.sqlite":
                write, read = header(source)
                entry["header_write"], entry["header_read"] = write, read
            files[name] = entry
        before = facts(fixtures, case, target_id)
        if before["schema_version"] != "2" or before["derived_version"] != "5":
            raise SystemExit(f"fixtures: case {case} is not schema 2/5")
        if before["integrity"] != "ok":
            raise SystemExit(f"fixtures: case {case} fails integrity_check")
        if not any(task[0] == target_id for task in before["tasks"]):
            raise SystemExit(f"fixtures: case {case} lacks the target task")
        if case == "A" and before["journal_mode"] != "wal":
            raise SystemExit("fixtures: case A is not in WAL mode")
        if case == "C" and before["journal_mode"] != "delete":
            raise SystemExit("fixtures: case C is not in rollback-journal mode")
        manifest["cases"][case] = {
            "label": label,
            "purpose": purpose,
            "restricted": restricted,
            "dir_mode": "0500" if restricted else "0700",
            "file_mode": "0400" if restricted else "0600",
            "files": files,
            "before": before,
        }

    # The source tree has been fully validated and the manifest built; only now create
    # the owned output and publish the bytes.
    prepare_assets(assets)
    for case in CASES:
        case_dir = assets / case
        case_dir.mkdir()
        for name in FILES[case]:
            source = require_regular(fixtures / case / name, f"{case}/{name}")
            shutil.copyfile(source, case_dir / name)
        print(f"fixture {case} {CASES[case][0]} journal={manifest['cases'][case]['before']['journal_mode']} "
              f"tasks={manifest['cases'][case]['before']['tasks_count']} "
              f"fields={manifest['cases'][case]['before']['fields_count']} "
              f"main={manifest['cases'][case]['files']['lists.sqlite']['sha256'][:12]}")

    (assets / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print(f"manifest sha256={sha256(assets / 'manifest.json')} target={target_id} "
          f"wal_only_task={wal_only[0]!r}")


if __name__ == "__main__":
    main()
