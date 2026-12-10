#!/usr/bin/env python3
"""One API 26 lists WAL receipt; reuse the accepted migration gate's wire and SQLite helpers."""
import argparse
from contextlib import closing
import io
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
migration = runpy.run_path(str(ROOT / "tools/api26-migration/gate.py"))
need, read, write, sha, b64, unb64, parse, encode, blob, git = (
    migration[key] for key in ("need", "read", "write", "sha", "b64", "unb64", "parse_json", "json_bytes", "blob", "git")
)
PIN = "1bf8c20074520c6ed5504f5b599859153ef08c01"
TREE = "c0af3189b525b5c1e6f80deb83233627379b5bb3"
LOCK_SHA = "46ea7aa2f07f43107047de6ea0352bb4152ef926f8643b2ef4508f7f415bbb8f"
PROTO = "api26-lists-wal-replay/2"
GUEST = "api26-lists-wal-guest/1"
REPO, PR, LABEL = "juev/lists", 509, "api26-lists-wal"
WITNESS = "text:57414C00F09F9A80"
UPDATE = "UPDATE lists SET name=CAST(X'57414C00F09F9A80' AS TEXT) WHERE id='inbox'"
IMAGE = "system-images;android-26;default;x86_64"
CAP, DB_CAP, WAL_CAP = migration["CAP"], migration["DB_CAP"], 16 * 1024
SOURCES = {
    "NativeStore.kt": ["cc0ed8314d7ed7d7d7b2e1f1740bf5e5f907cc5a", "8bfe8c38d478d4b09a5c032b86c2b54c4752ef549807dc8e44982694bac4a7c2"],
    "LogicalClock.kt": ["5e22fe02341762606a8a7412b43154d79fd46329", "f863031bf4a59d43dc915fa55568fa8186f41788102bef65bcce9705e37ef979"],
    "NativeStoreLists.kt": ["182d973cbed1d8f228327e55daed12fa60a5d85a", "2b743ec33e86070d8ef5943024cad2dc8da88f0a1f37a3c115b140ca6a26cbec"],
}
TEMPLATE = migration["TEMPLATE"]
OLD = "tools/api26-probe/"
DEP = b'\ndependencies { implementation("net.java.dev.jna:jna:5.17.0@aar") }\n'
JAVA = Path("app/src/main/java")
PACKAGE = JAVA / "org/evsyukov/lists"
BINDINGS = JAVA / "uniffi/lists_core/lists_core.kt"
ASSETS = Path("app/src/main/assets/fixtures")
SEED = ASSETS / "seed/lists.sqlite"
BINARY = "rust-target/debug/examples/lists-probe"
RUST_LOCK = "core/Cargo.lock"
WIRE = migration["WIRE"]
HEX40, HEX64, object_id = (migration[k] for k in ("HEX40", "HEX64", "object_id"))
HARNESS_FILES = (".github/workflows/android-api26-lists-wal.yml", "tools/api26-lists-wal/gate.py",
                 "tools/api26-lists-wal/ProbeActivity.kt")
INHERITED = (*migration["WRAPPER"], *(OLD + name for name in migration["INHERITED"]),
             "tools/api26-migration/gate.py")
DIAGNOSTICS = {"aapt2-version.txt": 512, "apk.sha256": 512, "apk-badging.txt": 8192, "apk-manifest.txt": 8192,
               "fixture.stdout": 8192, "fixture.stderr": 8192, "lists.stdout": 8192, "lists.stderr": 8192,
               **{f"runtime/{name}": cap for name, cap in WIRE.items()},
               **{f"runtime/{name}": 4096 for name in ("wait-for-device.err", "adb-features.err", "install.txt",
                   "package-path.txt", "am-start.txt", "polled.txt", "markers-read.err", "results-read.err")},
               **{f"runtime/{name}": 65536 for name in ("logcat-poll.txt", "logcat-full.txt",
                   "dumpsys-package.txt", "dumpsys-activities.txt", "ps.txt")}}


def harness_identity(head, base, tree, base_tree):
    pins = dict(head=head, base=base, tree=tree, base_tree=base_tree)
    for name, value in pins.items():
        migration["matches"](value, HEX40, f"reviewed harness {name}")
    need(head != PIN and head != base, "harness head must differ from the source pin and PR base")
    return dict(pins, repository=REPO, pr=PR)


def attest(head, base, event_file, repository):
    for name, value in (("head", head), ("base", base)):
        migration["matches"](value, HEX40, f"reviewed harness {name}")
    event = parse(read(event_file, CAP))
    pr = event["pull_request"]
    need(repository == REPO == event["repository"]["full_name"]
         and event["action"] == "labeled" and event["label"]["name"] == LABEL
         and pr["number"] == PR and pr["draft"] is True and pr["state"] == "open"
         and pr["head"]["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == REPO
         and pr["head"]["sha"] == head and pr["base"]["sha"] == base, "not the reviewed same-repo draft event")
    need(object_id("HEAD", "commit") == head and object_id(head, "commit") == head
         and object_id(base, "commit") == base, "harness checkout/base differs from the reviewed commits")
    for src in (*HARNESS_FILES, *INHERITED):
        need(read(ROOT / src, CAP) == blob(head, src), f"harness checkout differs: {src}")
    return harness_identity(head, base, object_id(head, "tree"), object_id(base, "tree"))


def compiled_inputs():
    need(object_id(PIN, "tree") == TREE, "published source tree differs")
    for src in INHERITED:
        need(read(ROOT / src, CAP) == blob(PIN, src), f"inherited bytes differ: {src}")
    inputs = {Path(name): blob(PIN, OLD + name) for name in TEMPLATE}
    inputs[Path("app/build.gradle.kts")] += DEP
    inputs[PACKAGE / "ProbeActivity.kt"] = read(Path(__file__).with_name("ProbeActivity.kt"), CAP)
    for name, (oid, digest) in SOURCES.items():
        ref = f"{PIN}:{migration['KOTLIN']}{name}"
        data = git("cat-file", "blob", ref)
        need(git("rev-parse", "--verify", ref).decode().strip() == oid and sha(data) == digest, f"pinned Kotlin blob differs: {name}")
        inputs[PACKAGE / name] = data
    return inputs


def manifest(seed):
    return dict(protocol=GUEST, result_cap=migration["markers"].RESULTS_MAX,
                cases={"seed": {"files": {"lists.sqlite": dict(len=len(seed), sha256=sha(seed))}}})


def prepare(out, head, base, event_file, repository):
    harness = attest(head, base, event_file, repository)
    inputs = compiled_inputs()
    out.mkdir()
    write(out / "harness.json", encode(harness))
    print(encode(harness).decode(), end="")
    for path, data in inputs.items():
        target = out / "project" / path
        target.parent.mkdir(parents=True, exist_ok=True)
        write(target, data)
    rust = out / "rust-src"
    rust.mkdir()
    with tarfile.open(fileobj=io.BytesIO(git("archive", PIN, "core", "rust-toolchain.toml"))) as archive:
        archive.extractall(rust, filter="data")


def checkpoint(path, update=False):
    with closing(sqlite3.connect(path)) as db:
        need(db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",), "host WAL mode")
        if update:
            need(db.execute(UPDATE).rowcount == 1, "Rust reference Inbox update count")
            db.commit()
        need(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0), "host checkpoint failed")
    return migration["db_bytes"](path)


def rust_call(out, directory, command):
    stdout, stderr = (out / f"{command}.{stream}" for stream in ("stdout", "stderr"))
    need(not stdout.exists() and not stderr.exists(), "Rust captures must be fresh")
    deadline = int(time.clock_gettime(time.CLOCK_BOOTTIME) * 100) + 3000
    status = subprocess.check_output([sys.executable, str(ROOT / OLD / "scripts/preflight_capture.py"),
        "--label", f"Rust {command}", "--out", str(stdout), "--err", str(stderr), "--cap", "8192",
        "--deadline", str(deadline), "--", str(out / BINARY), str(directory), command], cwd=out / "rust-src")
    streams = [read(p, 8192) for p in (stdout, stderr)]
    need(status == f"0 {len(streams[0])} {len(streams[1])}\n".encode() and not streams[1], f"Rust {command} failed; see raw captures")
    return {"status": status.decode("ascii"), "stdout": b64(streams[0]), "stderr": b64(streams[1])}


def reference(out):
    project = out / "project"
    need(sha(blob(PIN, RUST_LOCK)) == sha(read(out / "rust-src" / RUST_LOCK, CAP)) == LOCK_SHA, "Rust lockfile drift")
    digest = migration["file_sha"](out / BINARY)
    binding_sha = sha(read(project / BINDINGS, CAP))
    directory = out / "rust-fixture"
    directory.mkdir()
    rust_call(out, directory, "fixture")
    seed = checkpoint(directory / "lists.sqlite")
    base = db_state(seed)
    need(inbox(base) == ["text", ""], "seed Inbox is not empty")
    asset = project / SEED
    asset.parent.mkdir(parents=True)
    write(asset, seed)
    write(project / ASSETS / "manifest.json", encode(manifest(seed)))
    ref = out / "rust-reference/lists.sqlite"
    ref.parent.mkdir()
    write(ref, seed)
    checkpointed = checkpoint(ref, update=True)
    write(out / "reference-input.sqlite", checkpointed)
    oracle = rust_call(out, ref.parent, "lists")
    final = migration["db_bytes"](ref)
    need(db_state(checkpointed) == db_state(final), "Rust lists changed logical state")
    need(migration["file_sha"](out / BINARY) == digest, "Rust binary changed")
    write(out / "oracle.json", encode(dict(oracle, lock=LOCK_SHA, binary=digest, bindings=binding_sha,
        input=sha(checkpointed), output=sha(final), seed=sha(seed))))
    check_project(out)


def check_project(out):
    project = out / "project"
    inputs = compiled_inputs()
    for path, data in inputs.items():
        need(read(project / path, CAP) == data, f"compiler input changed: {path}")
    expected = {p for p in inputs if p.parts[:3] == ("app", "src", "main")}
    expected |= {BINDINGS, SEED, ASSETS / "manifest.json"}
    src = project / "app/src"
    need({p.relative_to(project) for p in src.rglob("*") if p.is_file() or p.is_symlink()} == expected,
         "temporary source/asset inventory differs")
    oracle = parse(read(out / "oracle.json", 16384))
    seed = read(project / SEED, DB_CAP)
    need(oracle["seed"] == sha(seed) and oracle["bindings"] == sha(read(project / BINDINGS, CAP))
         and read(project / ASSETS / "manifest.json", 4096) == encode(manifest(seed)), "bindings/seed/manifest drift")
    return seed


def db_state(main, wal=b""):
    migration["header"](main)
    with tempfile.TemporaryDirectory(prefix="api26-lists-replay-") as directory:
        file = Path(directory) / "lists.sqlite"
        write(file, main)
        if wal:
            write(file.with_name("lists.sqlite-wal"), wal)
        # Open only disposable replay copies; immutable mode would ignore WAL.
        with closing(sqlite3.connect(file.as_uri() + ("?mode=ro" if wal else "?immutable=1"), uri=True)) as db:
            state = migration["state_on"](db)
    migration["require_integrity"](state, "lists fixture")
    migration["versions"](state, "5", "lists fixture")
    return state


def inbox(state):
    row, = (row for row in state["lists"] if row[0] == ["text", "inbox"])
    return row[1]


def projection(rows):
    fields = dict(id=str, name=str, color=str, icon=str, sort=str, show_done=bool,
                  default_priority=int, default_due_today=bool, archived=bool, open_count=int)
    need(type(rows) is list and len(rows) == 5, "Rust projection must have five rows")
    for row in rows:
        migration["keys"](row, fields, "Rust projection row")
        need(all(type(row[key]) is kind for key, kind in fields.items())
             and row["default_priority"] in range(4) and 0 <= row["open_count"] < 2**32
             and row["sort"] in ("manual", "due", "priority", "title", "start"), "Rust projection types/ranges differ")
    need(rows[0]["id"] == "inbox" and rows[0]["name"] == "WAL\0🚀"
         and {row["name"] for row in rows[1:]} == {"Projects 🚀", "zeta", "Ωmega", "Личное"}
         and len({row["id"] for row in rows}) == 5, "Rust projection does not distinguish Inbox and fixture rows")


def compare(guest, seed, reference_db, oracle_rows, launch, sqlite, files_dir):
    need((guest["protocol"], guest["launch"], guest["sqlite"]) == (GUEST, launch, sqlite), "guest launch or SQLite differs")
    if "failure" in guest:
        return dict(status="CAPTURE_FAILED", failure=guest["failure"], call=guest.get("call"))
    need(guest["seed"] == sha(seed) and seed[18:20] == b"\2\2", "seed identity or WAL header differs")
    need(guest["mode"] == "wal" and type(guest["autocheckpoint"]) is int and guest["autocheckpoint"] == 0, "writer WAL settings differ")
    snapshots = [guest[k] for k in ("baseline", "before", "after")]
    for snap, name in zip(snapshots, ("text:", WITNESS, WITNESS)):
        need(snap["writer_open"] is True and snap["in_transaction"] is False, "writer not open between committed transactions")
        need(snap["name"] == name, "writer Inbox observation differs")
        need(snap["main"] == sha(seed), "candidate main bytes differ")
        need(snap["journal"] is None or type(snap["journal"]) is int and snap["journal"] == 0, "unexpected rollback journal")
    baseline, before, after = [unb64(snap["wal"], WAL_CAP, "guest WAL") for snap in snapshots]
    need(not baseline and len(before) > 32 and before == after, "missing committed WAL frames or WAL changed")
    expected = db_state(seed)
    original = inbox(expected)
    need(original == ["text", ""], "checkpointed main Inbox must be empty")
    original[1] = "WAL\0🚀"
    try:
        live = db_state(seed, before)
    except (ValueError, sqlite3.Error) as error:
        raise ValueError(f"invalid candidate WAL: {error}") from error
    need(live == expected == db_state(reference_db), "guest WAL logical state does not equal the independent checkpointed reference's sole Inbox change")
    projection(oracle_rows)
    call = guest["call"]
    if "error" in call:
        path = f"{files_dir}/lists-wal-{launch}/lists.sqlite"
        err = call["error"]
        msg = err.get("message") or ""
        opened = (set(call) == {"error", "closes"} and call["closes"] == [] and err["suppressed"] == []
                  and err["class"] == "java.lang.IllegalStateException"
                  and msg.startswith(f"unvalidated database: {path}; refusing to modify it (read-only validation failed for the wal store: ")
                  and msg.endswith("; required schema_version=2, derived_version=5)")
                  and err["cause"] in {f"android.database.sqlite.{k}" for k in (
                      "SQLiteCantOpenDatabaseException", "SQLiteReadOnlyDatabaseException", "SQLiteException")}
                  and "org.evsyukov.lists.NativeStore.openDatabase" in err["frames"])
        return dict(status="READ_ONLY_OPEN_REFUSED" if opened else "LISTS_FAILED", call=call)
    need(encode(call["closes"]) == encode([dict(mode="ro", was_open=True, is_open=False)]), "expected one actually closed read-only handle")
    need(encode(call["rows"]) == encode(oracle_rows), "Kotlin/Rust ordered typed projection differs")
    return dict(status="PASS", checks=["lists-wal-only"], rows=len(oracle_rows), wal_sha256=sha(before))


def collect(out, evidence):
    seed = check_project(out)
    runtime = out / "runtime"
    wire = {name: b64(read(out / name if name == "apk.sha256" else runtime / (
        "apk.sha256" if name == "built-apk.sha256" else name), cap)) for name, cap in WIRE.items()}
    _, _, _, _, apk = migration["transport"](wire)
    need(migration["file_sha"](runtime / "installed.apk") == apk, "actual pulled APK drift")
    host = {key: os.environ[key] for key in ("GITHUB_ACTIONS", "RUNNER_ENVIRONMENT", "RUNNER_OS", "RUNNER_ARCH",
                                            "ImageOS", "ImageVersion", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "API26_IMAGE")}
    raw = encode(dict(protocol=PROTO, harness=parse(read(out / "harness.json", 4096)), comparator=comparator(),
        pin=PIN, tree=TREE, sources=SOURCES, host=host, transport=wire, seed=b64(seed),
        oracle=parse(read(out / "oracle.json", 16384)), reference=b64(read(out / "reference-input.sqlite", DB_CAP)),
        reference_final=b64(migration["db_bytes"](out / "rust-reference/lists.sqlite"))))
    print(seal(evidence, raw))


def seal(path, raw):
    need(0 < len(raw) <= CAP, "receipt exceeds bound or is empty")
    write(path, raw)
    need(read(path, CAP) == raw, "receipt write readback differs")
    return sha(raw)


def diagnostics(out, evidence):
    files, unavailable = {}, []
    for name, cap in DIAGNOSTICS.items():
        try:
            files[name] = b64(read(out / name, cap))
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            unavailable.append(name)
    record = dict(protocol="api26-lists-wal-diagnostics/1", harness=parse(read(out / "harness.json", 4096)),
                  files=files, unreadable_or_over_cap=unavailable)
    print(seal(evidence, encode(record)))


def checked(path, digest):
    migration["matches"](digest, HEX64, f"{path.name} seal")
    raw = read(path, CAP)
    need(sha(raw) == digest, f"{path.name} seal differs")
    return raw


def comparator():
    return {path: sha(read(ROOT / path, CAP)) for path in (
        "tools/api26-lists-wal/gate.py", "tools/api26-migration/gate.py", OLD + "scripts/markers.py")}


def readback(directory, harness, replay_sha, diagnostics_sha):
    expected = {"diagnostics.json"} | ({"replay-input.json"} if replay_sha else set())
    need({p.name for p in directory.iterdir()} == expected, "downloaded artifact inventory differs")
    diag = parse(checked(directory / "diagnostics.json", diagnostics_sha))
    need(diag["protocol"] == "api26-lists-wal-diagnostics/1" and diag["harness"] == harness,
         "diagnostic protocol or harness pins disagree")
    if not replay_sha:
        return dict(status="MISSING_REPLAY", harness=harness)
    return replay(checked(directory / "replay-input.json", replay_sha), harness)


def replay(raw, harness):
    need(0 < len(raw) <= CAP, "replay exceeds bound or is empty")
    doc = parse(raw)
    need((doc["protocol"], doc["pin"], doc["tree"], doc["sources"]) == (PROTO, PIN, TREE, SOURCES), "replay/source pin differs")
    need(doc["harness"] == harness, "reviewed harness pins disagree")
    need(doc["comparator"] == comparator(), "reviewed replay code differs")
    host = doc["host"]
    need(tuple(host[key] for key in ("GITHUB_ACTIONS", "RUNNER_ENVIRONMENT", "RUNNER_OS", "RUNNER_ARCH", "ImageOS", "API26_IMAGE"))
         == ("true", "github-hosted", "Linux", "X64", "ubuntu24", IMAGE), "runner/image identity differs")
    for key, pattern in (("GITHUB_RUN_ID", r"[1-9][0-9]*"), ("GITHUB_RUN_ATTEMPT", r"[1-9][0-9]*"), ("ImageVersion", r"[0-9.]+")):
        migration["matches"](host[key], pattern, key)
    oracle = doc["oracle"]
    seed, ref, final = (unb64(doc[k], DB_CAP, k) for k in ("seed", "reference", "reference_final"))
    need((oracle["seed"], oracle["input"], oracle["output"]) == tuple(map(sha, (seed, ref, final))), "Rust input/output identity differs")
    for key in ("binary", "bindings", "lock"):
        migration["matches"](oracle[key], migration["HEX64"], key)
    need(oracle["lock"] == LOCK_SHA, "Rust lock identity differs")
    stdout, stderr = (unb64(oracle[k], 8192, f"Rust {k}") for k in ("stdout", "stderr"))
    need(not stderr and oracle["status"] == f"0 {len(stdout)} 0\n" and stdout.endswith(b"\n"), "Rust lists capture did not succeed")
    guest, launch, sqlite, props, apk = migration["transport"](doc["transport"])
    need(db_state(ref) == db_state(final), "Rust changed reference logical state")
    files = migration["markers"].parse(unb64(doc["transport"]["markers.log"], WIRE["markers.log"], "markers"), launch)["markers"]["files_dir"]
    verdict = compare(guest, seed, ref, [parse(line) for line in stdout.split(b"\n")[:-1]], launch, sqlite, files)
    return dict(verdict, harness=harness, host=host, guest=props, sqlite=sqlite, apk_sha256=apk, launch=launch,
                replay_sha256=sha(raw))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    for mode in ("prepare", "reference", "check-project", "collect", "diagnostics", "replay"):
        cmd = sub.add_parser(mode)
        cmd.add_argument("path", type=lambda s: Path(s).absolute())
        if mode in ("collect", "diagnostics"):
            cmd.add_argument("evidence", type=Path)
        if mode in ("prepare", "replay"):
            for name in ("head", "base"):
                cmd.add_argument(f"--{name}", required=True)
        if mode == "prepare":
            cmd.add_argument("--event", type=Path, required=True)
            cmd.add_argument("--repository", required=True)
        if mode == "replay":
            for name in ("tree", "base-tree", "diagnostics-sha256"):
                cmd.add_argument(f"--{name}", required=True)
            cmd.add_argument("--replay-sha256", required=True)  # empty for diagnostics-only captures
    args = parser.parse_args()
    try:
        if args.mode == "collect":
            collect(args.path, args.evidence)
        elif args.mode == "diagnostics":
            diagnostics(args.path, args.evidence)
        elif args.mode == "replay":
            harness = harness_identity(args.head, args.base, args.tree, args.base_tree)
            verdict = readback(args.path, harness, args.replay_sha256, args.diagnostics_sha256)
            print(encode(verdict).decode(), end="")
            return 0 if verdict["status"] == "PASS" else 1
        elif args.mode == "prepare":
            prepare(args.path, args.head, args.base, args.event, args.repository)
        else:
            {"reference": reference, "check-project": check_project}[args.mode](args.path)
        return 0
    except (ValueError, OSError, TypeError, KeyError, IndexError, RecursionError, sqlite3.Error, subprocess.SubprocessError, tarfile.TarError) as error:
        print(json.dumps(dict(status="INVALID_EVIDENCE", error=str(error)[:2048])), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
