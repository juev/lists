#!/usr/bin/env python3
"""Prepare and replay the opt-in API 26 derived migration gate (stdlib only)."""

import argparse
import base64
from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
OLD = ROOT / "tools/api26-probe"
sys.path.insert(0, str(OLD / "scripts"))
import markers  # noqa: E402  (unchanged transport parser and limits)

PROTOCOL = "api26-migration-replay/1"
GUEST = "api26-migration-guest/1"
CAP = 1024 * 1024
DB_CAP = 256 * 1024
PR = 509
CANDIDATE = "a35b55849af0fda0b21c65d1cef7cc16c5fde427"
CANDIDATE_TREE = "61066aaa4a8f97aea9efd4a7e94db695960d9f05"
TAG = "2d597d1cee11e322d0f1bb682d0a01ee72343662"
RELEASE = "1e881713bd21c03c8b4022ec50cea91309d8612a"
FIXTURE = "android/app/src/test/resources/derived-v4/lists.sqlite"
FIXTURE_SHA = "633577d69bdcd9a14a4dbdd92614f59d0ace5a5fb4a1ead15e6485041bb85132"
KOTLIN = "android/app/src/main/java/org/evsyukov/lists/"
SOURCES = {
    "NativeStore.kt": ("0ca0356b6d4fc8eb4b6a8fcbcfd6864ce1cd2579",
                       "7590b0e4bb8243abe27aa11c9ecb37971902a64a202751d7803e7189c123fc60"),
    "LogicalClock.kt": ("5e22fe02341762606a8a7412b43154d79fd46329",
                        "f863031bf4a59d43dc915fa55568fa8186f41788102bef65bcce9705e37ef979"),
}
LOCK_SHA = "46ea7aa2f07f43107047de6ea0352bb4152ef926f8643b2ef4508f7f415bbb8f"
TEMPLATE = ("settings.gradle.kts", "build.gradle.kts", "gradle.properties", "app/build.gradle.kts",
            "app/src/main/AndroidManifest.xml")
INHERITED = ("run.sh", "scripts/check-apk.sh", "scripts/markers.py", "scripts/preflight_capture.py")
WRAPPER = ("android/gradlew", "android/gradle/wrapper/gradle-wrapper.jar",
           "android/gradle/wrapper/gradle-wrapper.properties")
TABLES = ("attachments", "blobs_uploaded", "caldav_calendars", "caldav_items", "fields", "filters",
          "kept", "lists", "meta", "outbox", "peers", "task_tags", "tasks")
DERIVED = frozenset(("attachments", "filters", "lists", "task_tags", "tasks"))
PERSISTENT = frozenset(TABLES) - DERIVED - {"blobs_uploaded"}
STATE_KEYS = ("integrity", "schema", *TABLES)
CASES = ("upgrade", "reopen", "rollback", "unsupported")
PROPS = ("ro.build.version.sdk", "ro.build.version.release", "ro.build.id", "ro.build.fingerprint",
         "ro.product.name", "ro.product.cpu.abi")
WIRE = {"launch-id.txt": 65, "markers.log": markers.MAX_BYTES,
        "probe-act-results.txt": markers.RESULTS_MAX, "runner-status.txt": markers.STATUS_MAX,
        "apk.sha256": 512, "built-apk.sha256": 512, "installed-apk.sha256": 512,
        "adb-features.txt": 4096, "shell-v2-preflight.out": 4096, "shell-v2-preflight.err": 4096,
        **{f"{prop}.txt": 512 for prop in PROPS}}
GONE = "a" * 64
KEPT = "b" * 64
STALE = "migration-stale-list"
FRESH = "migration-filter"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")


def need(condition, why):
    if not condition:
        raise ValueError(why)


def keys(value, wanted, name):
    need(type(value) is dict and set(value) == set(wanted), f"{name}: unexpected or missing keys")


def matches(value, pattern, name):
    need(type(value) is str and re.fullmatch(pattern, value) is not None, f"{name}: invalid value")
    return value


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def read(path, cap):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        before = os.fstat(source.fileno())
        need(stat.S_ISREG(before.st_mode) and 0 <= before.st_size <= cap, f"{path.name}: not a bounded regular file")
        data = source.read(cap + 1)
        after = os.fstat(source.fileno())
        need(len(data) == before.st_size == after.st_size and before.st_mtime_ns == after.st_mtime_ns,
             f"{path.name}: incomplete or changed read")
        return data


def write(path, data):
    with path.open("xb") as target:
        target.write(data)


def parse_json(data):
    def pairs(items):
        result = dict(items)
        need(len(items) == len(result), "JSON has duplicate keys")
        return result

    def invalid(value):
        raise ValueError(f"JSON constant {value} is not allowed")

    return json.loads(data.decode("utf-8"), object_pairs_hook=pairs, parse_constant=invalid)


def json_bytes(record):
    return (json.dumps(record, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def b64(data):
    return base64.b64encode(data).decode("ascii")


def unb64(value, limit, label):
    need(type(value) is str and len(value) <= ((limit + 2) // 3) * 4, f"{label}: encoded size")
    data = base64.b64decode(value, validate=True)
    need(len(data) <= limit and b64(data) == value, f"{label}: invalid or oversized bytes")
    return data


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def object_id(ref, kind):
    return matches(git("rev-parse", "--verify", f"{ref}^{{{kind}}}").decode().strip(), HEX40, ref)


def blob(commit, path):
    return git("cat-file", "blob", f"{commit}:{path}")


def equal_copy(source, target, data):
    if source is not None:
        need(source.read_bytes() == data, f"{source.name}: checkout differs from pinned blob")
    target.parent.mkdir(parents=True, exist_ok=True)
    write(target, data)
    need(target.read_bytes() == data, f"{target.name}: copy readback differs")


def manifest(data):
    return {"protocol": GUEST, "result_cap": markers.RESULTS_MAX,
            "cases": {"seed": {"files": {"lists.sqlite": {"len": len(data), "sha256": sha(data)}}}}}


def typed(value):
    if value is None:
        return ["null"]
    if type(value) is int:
        return ["int", str(value)]
    if type(value) is float:
        return ["real", struct.pack(">d", value).hex()]
    if type(value) is str:
        return ["text", value]
    if type(value) is bytes:
        return ["blob", value.hex()]
    raise ValueError("unrecognized SQLite storage class")


def query_rows(db, sql):
    return [[typed(value) for value in row] for row in db.execute(sql)]


def state_on(db):
    need(db.execute("PRAGMA encoding").fetchall() == [("UTF-8",)], "expected a UTF-8 database")
    state = {"integrity": query_rows(db, "PRAGMA integrity_check"),
             "schema": query_rows(db, "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name")}
    need({row[1][1] for row in state["schema"] if row[0] == ["text", "table"]} == set(TABLES),
         "SQLite table inventory differs")
    for table in TABLES:
        width = len(db.execute(f"SELECT * FROM {table} LIMIT 0").description)
        order = ",".join(map(str, range(1, width + 1)))
        state[table] = query_rows(db, f"SELECT * FROM {table} ORDER BY {order}")
    return state


def observe(path):
    # The caller admits a self-contained main file first. Never open an Activity database.
    with closing(sqlite3.connect(path.as_uri() + "?immutable=1", uri=True)) as db:
        return state_on(db)


def require_integrity(state, where):
    need(state["integrity"] == [[["text", "ok"]]], f"{where}: integrity_check was not exactly ok")


def versions(state, derived, where):
    assert_rows(state["meta"], "meta")
    meta = {row[0][1]: row[1] for row in state["meta"]}
    need(meta.get("schema_version") == ["text", "2"] and meta.get("derived_version") == ["text", derived],
         f"{where}: expected schema/derived 2/{derived}")


def db_bytes(path):
    for suffix in ("-wal", "-journal"):
        sidecar = path.with_name(path.name + suffix)
        if sidecar.exists() or sidecar.is_symlink():
            need(read(sidecar, 0) == b"", f"{path.name}: nonempty {suffix}")
    data = read(path, DB_CAP)
    header(data)
    return data


def header(data):
    need(len(data) >= 100 and data.startswith(b"SQLite format 3\0") and data[18:20] in (b"\1\1", b"\2\2"),
         "invalid SQLite main header")


def admit_history(data):
    need(sha(data) == FIXTURE_SHA, "historical v0.4.0 fixture digest differs")
    header(data)
    with tempfile.TemporaryDirectory(prefix="api26-history-") as directory:
        path = Path(directory) / "lists.sqlite"
        write(path, data)
        state = observe(path)
    versions(state, "4", "historical fixture")
    require_integrity(state, "historical fixture")
    need(len(state["fields"]) == 26 and len(state["tasks"]) == 5, "historical fixture row counts differ")


def make_seed(path):
    with closing(sqlite3.connect(path)) as db, db:
        # Deliberately prepare a clean rollback-journal input from the historical WAL-format
        # main. After the Kotlin commit we do not convert or otherwise edit the file to reopen it.
        need(db.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",), "cannot prepare clean seed")
        db.execute("INSERT INTO meta VALUES('tidy_hold','1')")
        db.execute("INSERT INTO lists(id,name) VALUES(?, 'Must disappear')", (STALE,))
        db.executemany("INSERT INTO blobs_uploaded VALUES(?)", [(GONE,), (KEPT,)])
        db.executemany("INSERT INTO fields VALUES(?,?,?,?,?,?)", [
            ("blob", GONE, "gone", "true", "900000000000-0000-aaaaaaaaaaaa", 1),
            ("filter", FRESH, "name", '"Migration 🧪"', "900000000000-0001-aaaaaaaaaaaa", 0),
            ("filter", FRESH, "spec", '{"z":1,"a":true}', "900000000000-0002-aaaaaaaaaaaa", 1),
        ])
        db.execute("INSERT INTO peers VALUES('aaaaaaaaaaaa',7)")
        db.execute("INSERT INTO outbox VALUES(1,x'0001ff',2)")


def input_states(history, seed):
    admit_history(history)
    header(seed)
    need(seed[18:20] == b"\1\1", "prepared seed is not clean rollback format")
    states = {}
    with tempfile.TemporaryDirectory(prefix="api26-inputs-") as directory:
        root = Path(directory)
        prepared = root / "derived-from-release.sqlite"
        write(prepared, history)
        make_seed(prepared)
        for name in ("seed", "rollback", "unsupported"):
            path = root / f"{name}.sqlite"
            write(path, seed)
            if name != "seed":
                with closing(sqlite3.connect(path)) as db, db:
                    if name == "rollback":
                        db.execute("DROP INDEX attachments_task")
                        db.execute("CREATE INDEX attachments_task ON fields(stamp)")
                    else:
                        db.execute("UPDATE meta SET value='6' WHERE key='derived_version'")
            states[name] = (sha(db_bytes(path)), observe(path))
        differences(states["seed"][1], observe(prepared), "prepared seed vs enriched release fixture")
    return states


def prepare(out, head, base, event_file, repository):
    matches(head, HEX40, "reviewed harness head")
    matches(base, HEX40, "reviewed harness base")
    event = parse_json(read(event_file, CAP))
    pr = event["pull_request"]
    need(event["action"] == "labeled" and event["label"]["name"] == "api26-migration"
         and pr["number"] == PR and pr["draft"] is True
         and pr["head"]["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == repository
         and pr["head"]["sha"] == head and pr["base"]["sha"] == base, "not the reviewed same-repo draft event")
    need(object_id("HEAD", "commit") == head and object_id(head, "commit") == head
         and object_id(base, "commit") == base and head != CANDIDATE,
         "harness checkout/base does not match the reviewed commits")
    need(object_id(CANDIDATE, "commit") == CANDIDATE and object_id(CANDIDATE, "tree") == CANDIDATE_TREE,
         "fixed candidate does not resolve to its reviewed tree")
    need(object_id("refs/tags/v0.4.0", "tag") == TAG and object_id(TAG, "commit") == RELEASE,
         "release tag object/peeled commit differs")
    own = Path(__file__).resolve().relative_to(ROOT).as_posix()
    for relative in (*WRAPPER, *(f"tools/api26-probe/{name}" for name in INHERITED)):
        data = blob(CANDIDATE, relative)
        need(blob(head, relative) == data == (ROOT / relative).read_bytes(), f"{relative}: inherited bytes changed")
    for relative in (own, "tools/api26-migration/ProbeActivity.kt", ".github/workflows/android-api26-migration.yml"):
        need((ROOT / relative).read_bytes() == blob(head, relative), f"{relative}: harness checkout differs")

    history = blob(CANDIDATE, FIXTURE)
    admit_history(history)
    out.mkdir()
    write(out / "historical.sqlite", history)
    project = out / "project"
    for name in TEMPLATE:
        relative = f"tools/api26-probe/{name}"
        equal_copy(None, project / name, blob(CANDIDATE, relative))
    kotlin = project / "app/src/main/java/org/evsyukov/lists"
    equal_copy(None, kotlin / "ProbeActivity.kt", blob(head, "tools/api26-migration/ProbeActivity.kt"))
    sources = {}
    for name, (oid, digest) in SOURCES.items():
        data = blob(CANDIDATE, KOTLIN + name)
        resolved = git("rev-parse", "--verify", f"{CANDIDATE}:{KOTLIN + name}").decode().strip()
        need(resolved == oid and sha(data) == digest, f"{name}: candidate blob differs")
        equal_copy(None, kotlin / name, data)
        sources[name] = {"blob": oid, "sha256": digest, "compiled_sha256": file_sha(kotlin / name)}
    assets = project / "app/src/main/assets/fixtures"
    seed = assets / "seed/lists.sqlite"
    equal_copy(None, seed, history)
    make_seed(seed)
    data = db_bytes(seed)
    input_states(history, data)
    write(assets / "manifest.json", json_bytes(manifest(data)))
    rust = out / "rust-src"
    rust.mkdir()
    with tarfile.open(fileobj=io.BytesIO(git("archive", CANDIDATE, "core", "rust-toolchain.toml"))) as archive:
        archive.extractall(rust, filter="data")
    need(file_sha(rust / "core/Cargo.lock") == LOCK_SHA, "extracted lockfile differs")
    attestation = {"harness": {"pr": PR, "head": head, "tree": object_id(head, "tree"),
                               "base": base, "base_tree": object_id(base, "tree")},
                   "candidate": {"commit": CANDIDATE, "tree": CANDIDATE_TREE, "sources": sources},
                   "fixture": {"tag": TAG, "commit": RELEASE, "sha256": sha(history)},
                   "comparator_sha256": file_sha(Path(__file__)),
                   "markers_sha256": file_sha(OLD / "scripts/markers.py")}
    write(out / "provenance.json", json_bytes(attestation))
    print(json.dumps(attestation, sort_keys=True))


def assets_seed(out):
    return out / "project/app/src/main/assets/fixtures/seed/lists.sqlite"


def check_project(out):
    # Check the effective source set immediately before and after the hosted Gradle build.
    src = out / "project/app/src/main"
    project = out / "project"
    expected = {f"java/org/evsyukov/lists/{name}" for name in (*SOURCES, "ProbeActivity.kt")}
    expected |= {"AndroidManifest.xml", "assets/fixtures/manifest.json", "assets/fixtures/seed/lists.sqlite"}
    need({p.relative_to(src).as_posix() for p in src.rglob("*") if p.is_file() or p.is_symlink()} == expected,
         "temporary main source/asset inventory differs")
    need({p.name for p in src.parent.iterdir()} == {"main"}, "unexpected source sets")
    for name in TEMPLATE:
        path = project / name
        need(read(path, CAP) == blob(CANDIDATE, f"tools/api26-probe/{name}"), f"{name}: build input changed")
    kotlin = src / "java/org/evsyukov/lists"
    for name, (_, digest) in SOURCES.items():
        need(sha(read(kotlin / name, CAP)) == digest, f"{name}: compiled copy changed")
    need(read(kotlin / "ProbeActivity.kt", CAP) == (ROOT / "tools/api26-migration/ProbeActivity.kt").read_bytes(),
         "Activity copy changed")
    data = db_bytes(assets_seed(out))
    need(read(src / "assets/fixtures/manifest.json", 4096) == json_bytes(manifest(data)), "APK fixture manifest differs")


def oracle(out):
    source = out / "rust-src"
    target = out / "rust-target"
    lock = source / "core/Cargo.lock"
    need(not target.exists() and file_sha(lock) == LOCK_SHA, "Rust output is not fresh or lock drifted")
    subprocess.run(["rustup", "toolchain", "install"], cwd=source, check=True)
    subprocess.run(["cargo", "build", "--locked", "--manifest-path", "core/Cargo.toml", "--example", "lists",
                    "--target-dir", str(target)], cwd=source, check=True)
    binary = target / "debug/examples/lists"
    need(binary.is_file() and not binary.is_symlink() and os.access(binary, os.X_OK), "compiled Rust CLI missing")
    binary_sha = file_sha(binary)
    seed = db_bytes(assets_seed(out))
    copy = out / "rust-copy/lists.sqlite"
    equal_copy(None, copy, seed)
    input_sha = file_sha(copy)
    stdout, stderr = out / "oracle.stdout", out / "oracle.stderr"
    uptime = Path("/proc/uptime").read_text().split()[0]
    whole, fraction = uptime.split(".")
    deadline = int(whole) * 100 + int((fraction + "00")[:2]) + 3000
    completed = subprocess.check_output([sys.executable, str(OLD / "scripts/preflight_capture.py"),
        "--label", "lists oracle", "--out", str(stdout), "--err", str(stderr), "--cap", "4096",
        "--deadline", str(deadline), "--", str(binary), str(copy.parent), "list"], cwd=source)
    result = re.fullmatch(rb"0 ([0-9]{1,4}) ([0-9]{1,4})\n", completed)
    need(result is not None, f"Rust lists <rust-copy> list did not complete successfully: {completed!r}")
    output = read(stdout, 4096)
    errors = read(stderr, 4096)
    need(len(output) == int(result[1]) and len(errors) == int(result[2]), "Rust output readback differs")
    need(file_sha(binary) == binary_sha and file_sha(lock) == LOCK_SHA, "Rust binary/lockfile changed")
    db = db_bytes(copy)
    need(not (copy.parent / "backups").exists(), "Rust created a backup for a derived-only migration")
    receipt = {"command": ["lists", "<rust-copy>", "list"], "exit": 0, "lock_sha256": LOCK_SHA,
               "binary_sha256": binary_sha, "input_sha256": input_sha, "database_sha256": sha(db),
               "stdout_sha256": sha(output), "stderr_sha256": sha(errors),
               "stdout": b64(output), "stderr": b64(errors)}
    write(out / "oracle.json", json_bytes(receipt))
    print(json.dumps({k: v for k, v in receipt.items() if k not in {"stdout", "stderr"}}, sort_keys=True))


def assert_rows(rows, name):
    need(type(rows) is list and len(rows) <= 128, f"{name}: rows missing or over cap")
    for row in rows:
        need(type(row) is list and 1 <= len(row) <= 24, f"{name}: invalid row width")
        for cell in row:
            need(type(cell) is list and (cell == ["null"] or (len(cell) == 2 and type(cell[1]) is str)),
                 f"{name}: malformed typed cell")
            tag = cell[0]
            if tag == "int":
                text = matches(cell[1], r"0|-?[1-9][0-9]{0,18}", name)
                need(-(1 << 63) <= int(text) < (1 << 63), f"{name}: invalid SQLite integer")
            elif tag == "real":
                matches(cell[1], r"[0-9a-f]{16}", name)
            elif tag == "text":
                need(len(cell[1].encode("utf-8")) <= 4096, f"{name}: oversized text")
            elif tag == "blob":
                matches(cell[1], r"(?:[0-9a-f]{2}){0,4096}", name)
            else:
                need(cell == ["null"], f"{name}: unknown storage class")


SQL_TOKEN = re.compile(r"'(?:''|[^'])*'|[A-Za-z_][A-Za-z0-9_]*|[^\s]", re.ASCII)


def normalized_schema(schema):
    # v5 Rust emits whole-line comments and uses IF NOT EXISTS in its source DDL. SQLite
    # strips IF NOT EXISTS on storage. Discard only whole comment lines and token whitespace;
    # retain quoted strings, quoted case, columns, constraints, WHERE clauses and index keys.
    normalized = []
    for kind, name, table, ddl in schema:
        sql = () if ddl == ["null"] else tuple(SQL_TOKEN.findall(re.sub(r"(?m)^[ \t]*--[^\n]*\n", "", ddl[1])))
        normalized.append((kind, name, table, sql))
    return normalized


def differences(left, right, where):
    issues = []
    for relation in sorted(left.keys() | right.keys()):
        got, expected = left.get(relation), right.get(relation)
        if got == expected:
            continue
        if got is None or expected is None:
            issues.append(f"{relation}: missing relation")
            continue
        first = next((i for i, (a, b) in enumerate(zip(got, expected)) if a != b), min(len(got), len(expected)))
        a, b = got[first:first+1], expected[first:first+1]
        issues.append(f"{relation}: row {first + 1} of {len(got)}/{len(expected)}, got {repr(a)[:210]}, expected {repr(b)[:210]}")
    need(not issues, f"{where}: " + "; ".join(issues))


def preserved(state):
    result = {table: state[table] for table in PERSISTENT}
    result["meta"] = [r for r in result["meta"] if r[0] != ["text", "derived_version"]]
    result["schema"] = [r for r in state["schema"] if r[2][1] not in DERIVED]
    return result


def compare(guest, host, oracle, launch, sqlite):
    keys(guest, ("protocol", "launch", "sqlite", "cases", "relations"), "guest")
    need(guest["protocol"] == GUEST and guest["launch"] == launch and guest["sqlite"] == sqlite,
         "guest protocol, launch or SQLite identity differs")
    keys(guest["cases"], CASES, "guest cases")
    relations = guest["relations"]
    need(type(relations) is list and 1 <= len(relations) <= 8 * len(STATE_KEYS), "bad relation dictionary")
    for rows in relations:
        assert_rows(rows, "dictionary")
    used = set()
    snapshots = [(f"host {name}", digest, state) for name, (digest, state) in host.items()]
    oracle_sha, oracle_state = oracle
    snapshots.append(("Rust oracle", oracle_sha, oracle_state))
    seed_sha, seed_state = host["seed"]

    def snap(record, where):
        keys(record, ("main", "wal", "journal", "backup", "state"), where)
        matches(record["main"], HEX64, where + " main")
        need(record["backup"] is False, f"{where}: backup created or not observed")
        for name in ("wal", "journal"):
            size = record[name]
            need(size is None or (type(size) is int and size == 0), f"{where}: nonempty or invalid {name}")
        keys(record["state"], STATE_KEYS, where + " state")
        state = {}
        for name, index in record["state"].items():
            need(type(index) is int and 0 <= index < len(relations), f"{where}: invalid relation reference")
            used.add(index)
            state[name] = relations[index]
        require_integrity(state, where)
        snapshots.append((where, record["main"], state))
        return state

    def call(raw, modes, kind, where):
        keys(raw, ("closes", "outcome"), where)
        need(type(raw["closes"]) is list and len(raw["closes"]) == len(modes), f"{where}: unexpected close count")
        for close, mode in zip(raw["closes"], modes):
            keys(close, ("mode", "was_open", "is_open"), where + " close")
            need(close["mode"] == mode and close["was_open"] is True and close["is_open"] is False,
                 f"{where}: expected {mode} callback to really close the handle")
        outcome = raw["outcome"]
        need(type(outcome) is dict and outcome.get("kind") == kind,
             f"{where}: expected {kind}, observed {repr(outcome)[:260]}")
        return outcome

    versions(oracle_state, "5", "Rust oracle")
    require_integrity(oracle_state, "Rust oracle")
    differences(preserved(oracle_state), preserved(seed_state), "Rust oracle did not preserve service state")
    checks = []
    failures = []
    for case in CASES:
        raw = guest["cases"][case]
        keys(raw, ("seed_sha256", "before", "call", "after"), case)
        need(raw["seed_sha256"] == seed_sha, f"{case}: different APK seed")
        before, after = (snap(raw[phase], f"{case} {phase}") for phase in ("before", "after"))
        try:
            if case == "upgrade":
                need(raw["before"]["main"] == seed_sha, "upgrade: main is not the exact seed")
                differences(before, seed_state, "upgrade input")
                outcome = call(raw["call"], ("ro", "rw"), "returned", case)
                keys(outcome, ("kind", "close_failure", "journal"), case)
                need(outcome["close_failure"] is None and outcome["journal"] in ("Wal", "Rollback"),
                     "upgrade: commit did not return cleanly with an observed journal mode")
                versions(after, "5", case)
                differences(preserved(after), preserved(before), "Kotlin did not preserve service state")
                need(any(row[0] == ["text", STALE] for row in before["lists"])
                     and not any(row[0] == ["text", STALE] for row in after["lists"])
                     and not any(row[0] == ["text", FRESH] for row in before["filters"])
                     and any(row[0] == ["text", FRESH] for row in after["filters"])
                     and before["blobs_uploaded"] == [[["text", GONE]], [["text", KEPT]]]
                     and after["blobs_uploaded"] == [[["text", KEPT]]], "upgrade: rebuild sentinels disagree")
                differences({**after, "schema": normalized_schema(after["schema"])},
                            {**oracle_state, "schema": normalized_schema(oracle_state["schema"])},
                            "Kotlin != independently migrated Rust store")
            elif case == "reopen":
                # The consecutive captures must describe the same file with no intervening edit.
                need(raw["before"]["main"] == guest["cases"]["upgrade"]["after"]["main"],
                     "reopen: not the same just-migrated main")
                keys(call(raw["call"], ("ro",), "null", case), ("kind",), case)
                versions(before, "5", case)
                need(raw["before"]["main"] == raw["after"]["main"], "reopen: main bytes changed")
            else:
                modes = ("ro", "rw") if case == "rollback" else ("ro",)
                outcome = call(raw["call"], modes, "thrown", case)
                keys(outcome, ("kind", "class", "message", "suppressed"), case)
                msg = outcome["message"]
                need(outcome["suppressed"] == [] and type(msg) is str and 0 < len(msg.encode()) <= 2048,
                     f"{case}: missing exception diagnostic or failed rollback/close")
                differences(before, host[case][1], f"{case} input")
                if case == "rollback":
                    need(outcome["class"] == "android.database.sqlite.SQLiteException"
                         and "index attachments_task already exists" in msg,
                         f"rollback: not the after-admission DDL error: {msg[:240]}")
                    versions(after, "4", case)
                else:
                    need(outcome["class"] == "java.lang.IllegalStateException" and msg.startswith(
                        "unsupported data schema: observed schema_version=2, derived_version=6;"),
                        f"unsupported: not the 2/6 refusal: {msg[:240]}")
                    versions(after, "6", case)
                    need(raw["before"]["main"] == raw["after"]["main"], "unsupported: main bytes changed")
                differences(after, before, f"{case} changed committed logical state")
            checks.append(case)
        except ValueError as error:
            failures.append(str(error))
    need(used == set(range(len(relations))), "unreferenced raw relations")
    need(not failures, "; ".join(failures))
    # With no nonempty sidecars, a main digest determines one exact typed state.
    by_main = {}
    for where, digest, state in snapshots:
        known_where, known_state = by_main.setdefault(digest, (where, state))
        differences(state, known_state, f"{where}: same main as {known_where} has different typed state")
    return checks


def transport(raw):
    keys(raw, WIRE, "transport")
    wire = {n: unb64(raw[n], cap, n) for n, cap in WIRE.items()}
    launch = matches(wire["launch-id.txt"].decode("ascii"), r"[0-9a-f]{32}\n", "launch file")[:-1]
    result = wire["probe-act-results.txt"]
    log = wire["markers.log"]
    log.decode("utf-8")
    need(log.endswith(b"\n") and result, "missing results or incomplete marker log")
    parsed = markers.parse(log, launch)
    need(not (why := markers.refusal(parsed)), f"launch markers: {why}")
    sequence = ("on_create", "on_start", "sdk_int", "fingerprint", "files_dir", "sqlite", "done")
    messages = list(markers.messages(log, launch))
    need(len(messages) == len(sequence), "wrong number of launch-scoped messages")
    evidence = {name: markers.SHAPES[name].fullmatch(message) for name, message in zip(sequence, messages)}
    need(all(evidence.values()), "invalid or out-of-order launch-scoped message")
    created, started = evidence["on_create"].groups(), evidence["on_start"].groups()
    need(created[:2] == started and created[2:] == (evidence["sdk_int"][1], evidence["fingerprint"][1]),
         "launch lifecycle/device markers disagree")
    status, why = markers.parse_status(wire["runner-status.txt"])
    need(status is not None, f"runner: {why}")
    done, observed = parsed["done"], parsed["markers"]
    need(status["launch"] == launch and 0 <= int(status["polled_seconds"]) <= 300
         and status["markers_bytes"] == str(len(log)) and status["markers_sha256"] == sha(log)
         and status["results_bytes"] == str(len(result)) and status["results_sha256"] == sha(result)
         and status["done_sha256"] == done["sha256"] == sha(result), "runner/DONE does not bind the exact bytes")
    directory = matches(observed["files_dir"], r"/data/(?:user/0|data)/org\.evsyukov\.lists\.probe/files", "app files dir")
    need(done["results"] == directory + "/probe-act-results.txt", "DONE references a different result file")
    props = {p: matches(wire[f"{p}.txt"].decode("ascii"), r"[!-~]+\n", p)[:-1] for p in PROPS}
    need(props["ro.build.version.sdk"] == observed["sdk_int"] == "26"
         and props["ro.product.cpu.abi"] == "x86_64" and props["ro.build.fingerprint"] == observed["fingerprint"],
         "device identity disagrees")
    sqlite = matches(observed["sqlite"], r"[0-9]+\.[0-9]+\.[0-9]+", "guest SQLite")
    need(b"shell_v2" in wire["adb-features.txt"].splitlines()
         and wire["shell-v2-preflight.out"] == b"API26PREFLIGHT-STDOUT-5c1d9e\n"
         and wire["shell-v2-preflight.err"] == b"API26PREFLIGHT-STDERR-a7e4b2\n", "shell-v2 capture disagrees")
    hashes = []
    for name in ("apk.sha256", "built-apk.sha256", "installed-apk.sha256"):
        text = matches(wire[name].decode("ascii"), r"[0-9a-f]{64}  /[^\r\n]+\n", name)
        hashes.append(text[:64])
    need(len(set(hashes)) == 1, "checked, built and installed APKs differ")
    return parse_json(result), launch, sqlite, props, hashes[0]


def collect(out, evidence):
    check_project(out)
    runtime = out / "runtime"
    wire = {name: b64(read(out / name if name == "apk.sha256" else runtime / (
        "apk.sha256" if name == "built-apk.sha256" else name), cap)) for name, cap in WIRE.items()}
    transport(wire)
    record = {"protocol": PROTOCOL, "transport": wire,
              "provenance": parse_json(read(out / "provenance.json", 16384)),
              "manifest": parse_json(read(assets_seed(out).parent.parent / "manifest.json", 4096)),
              "historical": b64(db_bytes(out / "historical.sqlite")), "seed": b64(db_bytes(assets_seed(out))),
              "oracle": parse_json(read(out / "oracle.json", 16384)),
              "oracle_database": b64(db_bytes(out / "rust-copy/lists.sqlite"))}
    data = json_bytes(record)
    need(len(data) <= CAP, "replay envelope exceeds 1 MiB")
    write(evidence, data)
    need(read(evidence, CAP) == data, "replay file readback differs")
    print(f"replay_sha256={sha(data)} bytes={len(data)}")


def replay(data, head, base, tree, base_tree):
    need(0 < len(data) <= CAP, "replay envelope exceeds bound or is empty")
    record = parse_json(data)
    keys(record, ("protocol", "transport", "provenance", "manifest", "historical", "seed", "oracle", "oracle_database"),
         "replay envelope")
    need(record["protocol"] == PROTOCOL, "wrong replay protocol")
    provenance = record["provenance"]
    keys(provenance, ("harness", "candidate", "fixture", "comparator_sha256", "markers_sha256"), "provenance")
    harness = provenance["harness"]
    keys(harness, ("pr", "head", "tree", "base", "base_tree"), "harness")
    need(type(harness["pr"]) is int and harness["pr"] == PR and harness["head"] != CANDIDATE,
         "not this draft harness")
    for name in ("head", "tree", "base", "base_tree"):
        matches(harness[name], HEX40, name)
    need((harness["head"], harness["base"], harness["tree"], harness["base_tree"]) == (head, base, tree, base_tree),
         "reviewed harness pins disagree")
    need(provenance["comparator_sha256"] == file_sha(Path(__file__))
         and provenance["markers_sha256"] == file_sha(OLD / "scripts/markers.py"), "replay comparator/marker bytes differ")
    need(provenance["candidate"] == {"commit": CANDIDATE, "tree": CANDIDATE_TREE, "sources": {
        name: {"blob": oid, "sha256": digest, "compiled_sha256": digest} for name, (oid, digest) in SOURCES.items()}},
         "Kotlin candidate identity differs")
    need(provenance["fixture"] == {"tag": TAG, "commit": RELEASE, "sha256": FIXTURE_SHA}, "historical fixture identity differs")
    seed = unb64(record["seed"], DB_CAP, "seed")
    history = unb64(record["historical"], DB_CAP, "historical fixture")
    need(json_bytes(record["manifest"]) == json_bytes(manifest(seed)), "APK seed manifest differs")
    oracle_record = record["oracle"]
    keys(oracle_record, ("command", "exit", "lock_sha256", "binary_sha256", "input_sha256", "database_sha256",
                         "stdout_sha256", "stderr_sha256", "stdout", "stderr"), "Rust oracle")
    need(oracle_record["command"] == ["lists", "<rust-copy>", "list"]
         and type(oracle_record["exit"]) is int and oracle_record["exit"] == 0
         and oracle_record["lock_sha256"] == LOCK_SHA and oracle_record["input_sha256"] == sha(seed),
         "Rust oracle command, lockfile or seed differs")
    matches(oracle_record["binary_sha256"], HEX64, "Rust CLI digest")
    for stream in ("stdout", "stderr"):
        need(sha(unb64(oracle_record[stream], 4096, stream)) == oracle_record[stream + "_sha256"],
             f"Rust {stream} digest differs")
    oracle_db = unb64(record["oracle_database"], DB_CAP, "Rust oracle database")
    oracle_sha = sha(oracle_db)
    need(oracle_sha == oracle_record["database_sha256"], "Rust oracle DB digest differs")
    header(oracle_db)
    guest, launch, sqlite, props, apk = transport(record["transport"])
    host = input_states(history, seed)
    with tempfile.TemporaryDirectory(prefix="api26-oracle-replay-") as directory:
        path = Path(directory) / "lists.sqlite"
        write(path, oracle_db)
        checks = compare(guest, host, (oracle_sha, observe(path)), launch, sqlite)
    return {"status": "PASS", "checks": checks, "launch": launch, "fingerprint": props["ro.build.fingerprint"],
            "build_id": props["ro.build.id"], "abi": props["ro.product.cpu.abi"], "sdk": props["ro.build.version.sdk"],
            "sqlite": sqlite, "apk_sha256": apk, "result_sha256": sha(unb64(record["transport"]["probe-act-results.txt"],
            markers.RESULTS_MAX, "result")), "replay_sha256": sha(data), "harness": harness,
            "oracle_database_sha256": sha(oracle_db)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    for mode in ("prepare", "oracle", "check-project", "collect", "replay"):
        p = sub.add_parser(mode)
        p.add_argument("path", type=lambda value: Path(value).absolute())
        if mode in ("prepare", "replay"):
            p.add_argument("--head", required=True)
            p.add_argument("--base", required=True)
        if mode == "prepare":
            p.add_argument("--event", required=True, type=Path)
            p.add_argument("--repository", required=True)
        if mode == "collect":
            p.add_argument("evidence", type=Path)
        if mode == "replay":
            p.add_argument("--tree", required=True)
            p.add_argument("--base-tree", required=True)
    args = parser.parse_args()
    try:
        if args.mode == "prepare":
            prepare(args.path, args.head, args.base, args.event, args.repository)
        elif args.mode == "oracle":
            oracle(args.path)
        elif args.mode == "check-project":
            check_project(args.path)
        elif args.mode == "collect":
            collect(args.path, args.evidence)
        else:
            result = replay(read(args.path, CAP), args.head, args.base, args.tree, args.base_tree)
            print(json_bytes(result).decode(), end="")
        return 0
    except (ValueError, TypeError, IndexError, KeyError, OSError, RecursionError, sqlite3.Error,
            subprocess.SubprocessError, tarfile.TarError) as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
