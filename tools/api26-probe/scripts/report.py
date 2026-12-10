#!/usr/bin/env python3
"""Build the one replay artifact of the API 26 probe and decide it with the real gate.

    report.py <run out dir>
    report.py --replay <run out dir>
    report.py --final <run out dir>

``--replay`` is the pre-upload replay and ``--final`` is the post-download decision the
workflow makes. Both read the published inventory once through a held no-follow directory
descriptor, prove it against ``REPORT-MANIFEST.sha256``, and require the package identity
the packaging step recorded; ``--replay`` feeds exactly those checked bytes to the committed
gate in a fresh directory, and ``--final`` prints the checked verdict so the job turns red
only on a real, checked non-PASS. Neither is a second validator.

Two phases, with a hard boundary between them:

1. **Collect** the bounded facts this run produced -- the measured identity, the three
   APK digests, the install/package observations, the provenance attestation (with the
   exact source bytes it names), the generated fixture manifest and fixture bytes, the
   runner's own launch status, the complete launch-scoped marker log, the exact A-D bytes
   and one DONE fact -- into a single ``receipts/replay-input.json``. The document is
   deterministic and capped at 1 MiB. It is the *only* input the gate will read.
2. **Decide and publish**: invoke the committed ``check-results.py`` on that directory
   (the same entrypoint a reviewer runs on a downloaded artifact), then write the
   human report and the bounded diagnostic tails, compute ``REPORT-MANIFEST.sha256``
   over the exact published inventory, and verify that inventory, every per-file cap,
   the 2 MiB total and every digest on disk.

Integrity and verdict are separate. ``receipts/verdict.json`` is PASS/FAIL/
INPUT_INVALID; the process exit status is 0 exactly when the *artifact* is complete and
within its bounds, even if the probe verdict is FAIL -- a bounded, labeled failure is
worth keeping. An over-cap replay input, a refused existing output, a failed write, a
stale index, or a gate whose own exit status disagrees with its verdict (PASS 0, FAIL 1,
INPUT_INVALID 2) exits 1 and must not be uploaded.

No environment variable is evidence: the pins are copied into the document's
``expected`` object, and the gate never reads the environment. Diagnostics
(``diag-*.txt``) are never read by the gate, so their truncation cannot change a
verdict.
"""

import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import markers  # noqa: E402  (the one framing implementation, shared with run.sh)

GATE = HERE / "check-results.py"
PROBE = Path(os.environ.get("PROBE", "tools/api26-probe"))
FORMAT = "api26-probe-replay/3"
# The exact bound, not a round guess: the hosted fixtures are four 90,112-byte main files
# and two 16,512-byte WALs (393,472 bytes), the attested sources are 115,758 bytes (the two
# Kotlin files duplicated for the compiled copy, core/src/db.rs twice, and the fixture
# template), base64 expands those to 524,640 + 154,360 bytes, the generated manifest is
# under 6 KiB, the A-D result file is under 64 KiB, the bounded install blob is at most
# 16 KiB and the complete tag-scoped marker log is a few KiB. A conforming replay is
# therefore under 800 KiB; 1 MiB keeps every exact byte and leaves margin for a grown
# fixture without ever truncating. The gate reads the same cap.
INPUT_CAP = 1024 * 1024
# The authoritative marker input is the complete tag-scoped log, one line per Activity
# event, bounded by markers.MAX_BYTES. An over-bound log is refused, never scanned as a
# prefix: a prefix scan could see one DONE and miss a second. Its base64 form adds at most
# 87 KiB to the document, which the cap above carries.
MARKER_CAP = markers.MAX_BYTES
# The complete results file and the runner status are bounded by the same constants the
# runner stops at and the gate refuses over. A larger read is a packaging refusal, never a
# truncated document: complete bytes or nothing.
RESULTS_CAP = markers.RESULTS_MAX
STATUS_CAP = markers.STATUS_MAX
# The published inventory can hold the 1 MiB replay plus every per-file diagnostic cap
# (131072+131072+65536+262144+16384+8192+8192 = 622,592); 2 MiB bounds their sum while the
# per-file caps still bound each name independently.
TOTAL_LIMIT = 2 * 1024 * 1024
# The one documented exit status per machine verdict; the decision, the process that made
# it and the artifact-alone replay are only consistent when all three agree.
EXIT_FOR = {"PASS": 0, "FAIL": 1, "INPUT_INVALID": 2}
# The fixed identity of the bounded package is sha256(REPORT-MANIFEST.sha256). The packaging
# step records it; the pre-upload replay and the post-download final status must both prove
# the package they read has exactly that identity.
PACKAGE_ENV = "API26_PACKAGE_SHA256"
HEX64 = re.compile(r"^[0-9a-f]{64}$")
LAUNCH_ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")

LIMITS = {
    "replay-input.json": INPUT_CAP,
    "verdict.json": 131072,
    "verdict.txt": 131072,
    "report.md": 65536,
    "diag-logcat.txt": 262144,
    "diag-activity-state.txt": 16384,
    "diag-processes.txt": 8192,
    "REPORT-MANIFEST.sha256": 8192,
}
# Written in this order, indexed after every one of them is final.
PUBLISHED = ("replay-input.json", "verdict.json", "verdict.txt", "report.md",
             "diag-logcat.txt", "diag-activity-state.txt", "diag-processes.txt")
INDEX = "REPORT-MANIFEST.sha256"
DIAGNOSTICS = ("diag-logcat.txt", "diag-activity-state.txt", "diag-processes.txt")

IDENTITY_FILES = {
    "sdk": "ro.build.version.sdk.txt",
    "release": "ro.build.version.release.txt",
    "build_id": "ro.build.id.txt",
    "fingerprint": "ro.build.fingerprint.txt",
    "product": "ro.product.name.txt",
    "abi": "ro.product.cpu.abi.txt",
}
# The runner's own status, one ``key=value`` line per field, written by run.sh only after an
# accepted read. The collector copies the exact bytes into the input and parses them with
# ``markers.parse_status`` -- the same function the gate calls on those same bytes. A status
# that is missing, incomplete, over-bound or does not describe the collected bytes is a
# failure.
SOURCE_PATHS = (
    "android/app/src/main/java/org/evsyukov/lists/NativeStore.kt",
    "android/app/src/main/java/org/evsyukov/lists/LogicalClock.kt",
    "tools/api26-probe/app/src/main/java/org/evsyukov/lists/NativeStore.kt",
    "tools/api26-probe/app/src/main/java/org/evsyukov/lists/LogicalClock.kt",
    "core/src/db.rs",
    "tools/api26-probe/api26_fixtures.rs",
)
# The base version of each contract source, written by provenance.sh, so the gate can
# recompute the promised base_sha256 and git blob from bounded bytes instead of trusting it.
# A Kotlin source that the pinned base does not track has no base bytes at all: its
# provenance row states the absence instead, so this list is a bound, not a quota.
BASE_SOURCE_PATHS = (
    "android/app/src/main/java/org/evsyukov/lists/NativeStore.kt",
    "android/app/src/main/java/org/evsyukov/lists/LogicalClock.kt",
    "core/src/db.rs",
)
SCAN = 8 * 1024 * 1024


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def blob(data):
    import base64
    return {"len": len(data), "sha256": sha256(data),
            "b64": base64.b64encode(data).decode("ascii")}


def lstat_type(path):
    try:
        mode = Path(path).lstat().st_mode
    except OSError:
        return "unavailable"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "dir"
    if stat.S_ISLNK(mode):
        return "symlink"
    return "other"


def read_bytes(path, limit):
    path = Path(path)
    try:
        if lstat_type(path) != "file":
            return b""
        with open(path, "rb") as handle:
            return handle.read(limit)
    except OSError:
        return b""


def read_text(path, limit):
    return read_bytes(path, limit).decode("utf-8", "replace")


def tail(path, limit):
    """The last bytes of a diagnostic, with a visible truncation marker inside the cap."""
    data = read_bytes(path, SCAN)
    if len(data) <= limit:
        return data
    marker = b"[diagnostic truncated; never part of the verdict]\n"
    return marker + data[-(limit - len(marker)):]


def parse_provenance(raw):
    fields = {}
    files = {}
    for row in raw.decode("utf-8", "replace").splitlines():
        simple = re.match(r"^([a-z0-9_]+)=(\S+)$", row)
        if simple:
            fields[simple.group(1)] = simple.group(2)
            continue
        contract = re.match(
            rf"^(NativeStore\.kt|LogicalClock\.kt) "
            rf"head_sha256=([0-9a-f]{{64}}) copy_sha256=([0-9a-f]{{64}}) "
            rf"base_sha256=([0-9a-f]{{64}}) git_blob=([0-9a-f]{{40}}) bytes=(\d+)$", row)
        if contract:
            name = contract.group(1)
            files[name] = {"head_sha256": contract.group(2),
                           "copy_sha256": contract.group(3),
                           "base_sha256": contract.group(4),
                           "git_blob": contract.group(5),
                           "bytes": int(contract.group(6))}
            continue
        absent = re.match(
            r"^(NativeStore\.kt|LogicalClock\.kt) "
            r"head_sha256=([0-9a-f]{64}) copy_sha256=([0-9a-f]{64}) "
            r"base_absent=1 base_commit=([0-9a-f]{40}) "
            r"git_blob=([0-9a-f]{40}) bytes=(\d+)$", row)
        if absent:
            name = absent.group(1)
            files[name] = {"head_sha256": absent.group(2),
                           "copy_sha256": absent.group(3),
                           "base_absent": True,
                           "base_commit": absent.group(4),
                           "git_blob": absent.group(5),
                           "bytes": int(absent.group(6))}
            continue
        core = re.match(r"^core/src/db\.rs head_sha256=([0-9a-f]{64}) "
                        r"base_sha256=([0-9a-f]{64}) git_blob=([0-9a-f]{40})$", row)
        if core:
            files["core/src/db.rs"] = {"head_sha256": core.group(1),
                                       "base_sha256": core.group(2),
                                       "git_blob": core.group(3)}
            continue
        template = re.match(r"^tools/api26-probe/api26_fixtures\.rs "
                            r"template_sha256=([0-9a-f]{64})$", row)
        if template:
            files["tools/api26-probe/api26_fixtures.rs"] = {
                "template_sha256": template.group(1)}
    return fields, files


def fixture_bundle(errors):
    """Fixture bytes and any non-regular entry; the manifest never suppresses this."""
    root = PROBE / "app/src/main/assets/fixtures"
    violations = []
    fixtures = {}
    if lstat_type(root) != "dir":
        violations.append(f"{root} is a {lstat_type(root)}, not a directory")
        return fixtures, violations
    for case in "ABCD":
        case_dir = root / case
        if lstat_type(case_dir) != "dir":
            violations.append(f"case {case} is a {lstat_type(case_dir)}, not a directory")
            continue
        try:
            entries = sorted(path.name for path in case_dir.iterdir())
        except OSError as exc:
            errors.append(f"cannot list {case_dir}: {type(exc).__name__}: {exc}")
            continue
        for name in entries:
            path = case_dir / name
            kind = lstat_type(path)
            if kind != "file":
                violations.append(f"{case}/{name} is a {kind}, not a regular file")
                continue
            data = read_bytes(path, INPUT_CAP + 1)
            if not data:
                errors.append(f"fixture {case}/{name} is missing or empty")
                continue
            fixtures[f"{case}/{name}"] = blob(data)
    return fixtures, violations


def base_entry_state(path):
    """Classify a base path so a failed stat is never read as the attested absence.

    ``lstat_type`` folds "there is no such entry" and a failed stat into ``unavailable``.
    Here only ``FileNotFoundError`` may realise the absence provenance.txt declares; every
    other outcome is an existing entry or a stat error, and both contradict the absence.
    """
    try:
        mode = Path(path).lstat().st_mode
    except FileNotFoundError:
        return "missing"
    except OSError as exc:
        return f"unreadable ({type(exc).__name__}: {exc})"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISDIR(mode):
        return "directory"
    if stat.S_ISLNK(mode):
        return "symlink"
    return "special"


def source_bundle(out, errors, absent_base=()):
    sources = {}
    for rel in SOURCE_PATHS:
        path = Path(rel)
        kind = lstat_type(path)
        if kind != "file":
            errors.append(f"source {rel} is a {kind}, not a regular file")
            continue
        data = read_bytes(path, INPUT_CAP + 1)
        if not data:
            errors.append(f"source {rel} is missing or empty")
            continue
        sources[rel] = blob(data)
    # The base bytes are what base_sha256 promises; without them the digest cannot be
    # recomputed, so a missing base is a verdict failure rather than a silent waiver. The one
    # exception is a path that provenance.txt says the pinned base tree does not track, and
    # only a name with no entry at all may realise that absence. An existing entry (empty or
    # not), a non-regular entry or a failed stat/read is a contradiction, so it refuses the
    # package instead of degrading to a note that disappears on replay.
    contradictions = []
    for rel in BASE_SOURCE_PATHS:
        path = out / "base" / rel
        state = base_entry_state(path)
        if state == "missing":
            if rel not in absent_base:
                errors.append(f"base source {rel} is missing")
            continue
        if rel in absent_base:
            contradictions.append(
                f"base source {rel} cannot stand in for the declared absence ({state}); "
                f"refusing to package a contradicted absence")
            continue
        if state != "file":
            errors.append(f"base source {rel} is not a regular file ({state})")
            continue
        data = read_bytes(path, INPUT_CAP + 1)
        if not data:
            errors.append(f"base source {rel} is missing or empty")
            continue
        sources[f"base:{rel}"] = blob(data)
    return sources, contradictions


def first_token(path):
    rows = read_text(path, 4096).split()
    return rows[0] if rows else ""


def observed_version(path):
    match = re.search(r"^\s*versionName=(\S+)\s*$", read_text(path, 65536), re.MULTILINE)
    return match.group(0).strip() if match else ""


def collect(out):
    """Returns (document, verdict_problems, refusals). Missing facts are verdict
    failures; a contradicted base absence or an over-bound authoritative input is a
    packaging refusal, because such a document could only be built from a partial read."""
    errors = []

    identity = {key: read_text(out / "runtime" / name, 65536).strip()
                for key, name in IDENTITY_FILES.items()}

    manifest_path = PROBE / "app/src/main/assets/fixtures/manifest.json"
    manifest_raw = read_bytes(manifest_path, INPUT_CAP + 1)
    manifest_blob = blob(manifest_raw) if manifest_raw else None

    provenance_raw = read_bytes(out / "provenance.txt", 65536)
    fields, files = parse_provenance(provenance_raw)
    # A Kotlin row that states the base does not carry the file is the only reason a base
    # byte may be missing; the gate re-checks that statement against the bytes, so it cannot
    # excuse a base version the row also digests.
    absent_base = set()
    for name, row in files.items():
        if not (isinstance(row, dict) and row.get("base_absent") is True):
            continue
        for rel in BASE_SOURCE_PATHS:
            if rel.rsplit("/", 1)[-1] == name:
                absent_base.add(rel)

    fixtures, violations = fixture_bundle(errors)
    sources, refusals = source_bundle(out, errors, absent_base)

    # The per-launch id run.sh recorded. Without it there is no way to tell this launch's
    # evidence from an older one, so the marker set stays empty and the verdict is a FAIL;
    # nothing is ever filled in from an untagged log line.
    launch_id = read_text(out / "runtime/launch-id.txt", 128).strip()
    if not LAUNCH_ID.fullmatch(launch_id):
        errors.append("runtime/launch-id.txt is missing or malformed; no per-launch marker")
        launch_id = ""

    # The complete tag-scoped log, read once and bounded. An over-bound log is refused
    # instead of scanned as a prefix: a prefix could hold one DONE while the tail holds a
    # second, so a partial read cannot decide this launch.
    marker_raw = read_bytes(out / "runtime/markers.log", MARKER_CAP + 1)
    if len(marker_raw) > MARKER_CAP:
        refusals.append(f"runtime/markers.log is over the {MARKER_CAP}-byte bound; "
                        "refusing to scan a prefix")
        marker_raw = b""
    parsed = markers.parse(marker_raw, launch_id)
    marker_facts, done = parsed["markers"], parsed["done"]
    # The SQLite version is the one the Activity measured in this launch, not a second,
    # unscoped pass over the buffer.
    identity["sqlite"] = marker_facts["sqlite"]

    results_raw = read_bytes(out / "runtime/probe-act-results.txt", RESULTS_CAP + 1)
    if len(results_raw) > RESULTS_CAP:
        refusals.append(f"runtime/probe-act-results.txt is over the {RESULTS_CAP}-byte "
                        "bound; refusing a truncated results file")
        results_raw = b""
    install_raw = read_bytes(out / "runtime/install.txt", 16384)

    # The runner's own status, read with one byte over the bound so an oversized file is
    # refused rather than cut. Its exact bytes travel into the document; the collector and
    # the gate parse those same bytes with one parser.
    status_raw = read_bytes(out / "runtime/runner-status.txt", STATUS_CAP + 1)
    if len(status_raw) > STATUS_CAP:
        refusals.append(f"runtime/runner-status.txt is over the {STATUS_CAP}-byte bound; "
                        "refusing a truncated status")
        status_raw = b""
    runner, runner_problem = markers.parse_status(status_raw)
    if runner is None or runner_problem:
        errors.append(runner_problem or "runtime/runner-status.txt is unreadable")
    else:
        if runner["launch"] != launch_id:
            errors.append("runtime/runner-status.txt names a different launch than launch-id.txt")
        if int(runner["markers_bytes"]) != len(marker_raw) or \
                runner["markers_sha256"] != sha256(marker_raw):
            errors.append("runtime/runner-status.txt does not describe markers.log")
        if not results_raw:
            errors.append("runtime/probe-act-results.txt is missing; the status has no results")
        elif int(runner["results_bytes"]) != len(results_raw) or \
                runner["results_sha256"] != sha256(results_raw):
            errors.append("runtime/runner-status.txt does not describe probe-act-results.txt")
        elif done is None or runner["done_sha256"] != done["sha256"]:
            errors.append("runtime/runner-status.txt does not attest this launch's DONE sha256")
    document = {
        "format": FORMAT,
        "expected": {
            "api": os.environ.get("EXPECTED_API", "").strip(),
            "abi": os.environ.get("EXPECTED_ABI", "").strip(),
            "fingerprint": os.environ.get("EXPECTED_FINGERPRINT", "").strip(),
            "sqlite": os.environ.get("EXPECTED_SQLITE", "").strip(),
            "head": os.environ.get("CANDIDATE_SHA", "").strip(),
            "base": os.environ.get("PR_BASE_SHA", "").strip(),
            "pr_number": os.environ.get("PR_NUMBER", "").strip(),
        },
        "identity": identity,
        "apk": {
            "checked": first_token(out / "apk.sha256"),
            "built": first_token(out / "runtime/apk.sha256"),
            "installed": first_token(out / "runtime/installed-apk.sha256"),
        },
        "package": {
            "path": read_text(out / "runtime/package-path.txt", 4096).strip(),
            "version": observed_version(out / "runtime/dumpsys-package.txt"),
        },
        "provenance": dict(fields, files=files),
        "source_bytes": sources,
        "manifest": manifest_blob,
        "fixtures": fixtures,
        "fixture_violations": violations,
        # The launch identity, the runner's own status and the exact bytes that status
        # describes. The gate refuses a document that lacks any of them or whose digests
        # do not match: a DONE alone is not evidence that the launch completed.
        "launch": launch_id,
        "runner": runner if runner is not None else {"status": "missing"},
        "runner_status": blob(status_raw) if status_raw else None,
        "marker_log": blob(marker_raw) if marker_raw else None,
        "markers": marker_facts,
        "results": blob(results_raw) if results_raw else None,
    }
    if done is not None:
        document["done"] = done
    else:
        # An absent or duplicated DONE is a verdict failure, never a silent pass.
        document["done"] = {"ok": False, "sha256": ""}
    if install_raw:
        document["install"] = blob(install_raw)
    return document, errors, refusals


def serialize(document):
    return (json.dumps(document, sort_keys=True, separators=(",", ":"),
                       ensure_ascii=True) + "\n").encode("ascii")


def run_gate(directory, dir_fd):
    """Run the committed entrypoint and keep the verdict bound to the held descriptor.

    ``directory`` is the fresh directory this process created and opened as ``dir_fd``
    before the call. The child starts in it, but the verdict is read back through the open
    descriptor, never through the pathname, so a later rename or replacement of the name
    cannot redirect the capture. If the name no longer denotes the held object, the child
    writes elsewhere and the held directory has no verdict, so the run fails closed. The
    model is the ordinary disposable runner; this is not a defence against a concurrent
    writer already able to run as the same user.
    """
    env = {"LC_ALL": "C.UTF-8", "PATH": "/usr/bin:/bin"}
    try:
        proc = subprocess.run([sys.executable, str(GATE), "."],
                              cwd=str(directory), env=env, capture_output=True)
    except OSError as exc:
        return None, (f"the gate could not be started in the held directory: "
                      f"{type(exc).__name__}: {exc}")
    return proc, None


def package_identity(bodies):
    """The fixed identity of the bounded package: sha256 of its own index bytes."""
    index_body = bodies.get(INDEX)
    return sha256(index_body) if index_body is not None else ""


def pinned_identity(bodies, where):
    """Require the package to be the exact one the packaging step recorded.

    Returns ``(identity, problem)``. The expected digest comes from the packaging step's
    output, never from the package being checked, so a self-consistent replacement with a
    different index is refused instead of being accepted as a new original.
    """
    identity = package_identity(bodies)
    expected = os.environ.get(PACKAGE_ENV, "").strip()
    if not HEX64.fullmatch(expected):
        return identity, (f"{where}: no pinned package identity in {PACKAGE_ENV}; "
                          "refusing to decide an unpinned package")
    if identity != expected:
        return identity, (f"{where}: package sha256 {identity} (sha256 of {INDEX}) "
                          f"differs from the pinned {expected}")
    return identity, None


def record_identity(identity):
    """Print the fixed identity and hand it to the next workflow step when asked."""
    print(f"package sha256: {identity}")
    target = os.environ.get("GITHUB_OUTPUT")
    if not target:
        return
    try:
        with open(target, "a", encoding="utf-8") as handle:
            handle.write(f"package-sha256={identity}\n")
    except OSError as exc:
        print(f"note: package identity not recorded in GITHUB_OUTPUT: "
              f"{type(exc).__name__}: {exc}")


def show(name):
    """A name as text that always encodes: a stray surrogate must not crash a report."""
    return str(name).encode("utf-8", "backslashreplace").decode("utf-8")


def read_regular(name, limit, dir_fd=None):
    """Read one regular file without following a link; returns (bytes, problem).

    ``O_NOFOLLOW`` refuses a swapped final component and the type check runs on the very
    descriptor that is read, so a name that turns into a directory, a FIFO or a link
    between the listing and the read is refused instead of followed or blocked on.
    ``dir_fd`` binds the read to the already checked directory.
    """
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError as exc:
        return None, (f"{show(name)} cannot be opened without following a link: "
                      f"{type(exc).__name__}: {exc}")
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None, f"{show(name)} is not a regular file on disk"
        data = bytearray()
        while len(data) < limit:
            chunk = os.read(fd, limit - len(data))
            if not chunk:
                break
            data += chunk
        return bytes(data), None
    except OSError as exc:
        return None, f"{show(name)} cannot be read: {type(exc).__name__}: {exc}"
    finally:
        os.close(fd)


def write_regular(name, data, dir_fd):
    """Create one regular file relative to the held directory, never through a pathname.

    ``O_EXCL`` refuses an existing entry (including a symlink), so a producer-owned name
    cannot be redirected or truncated by something that was placed there first.
    """
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=dir_fd)
    except OSError as exc:
        return f"{show(name)} cannot be created: {type(exc).__name__}: {exc}"
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                return f"{show(name)} cannot be written completely"
            view = view[written:]
    except OSError as exc:
        return f"{show(name)} cannot be written: {type(exc).__name__}: {exc}"
    finally:
        os.close(fd)
    return None


def read_verdict(dir_fd):
    """Read and parse ``verdict.json`` relative to a held, checked directory descriptor.

    Returns ``(raw_bytes, payload, problem)``. The raw bytes are the exact bytes the exit
    status is bound to and the bytes that are later hashed, indexed and verified, so the
    decision and the packaged artifact can never come from two different reads.
    """
    raw, problem = read_regular("verdict.json", LIMITS["verdict.json"] + 1, dir_fd=dir_fd)
    if problem:
        return None, None, f"verdict.json is unusable: {problem}"
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        return None, None, f"verdict.json is unusable: {type(exc).__name__}: {exc}"
    if not isinstance(payload, dict) or payload.get("verdict") not in EXIT_FOR:
        return None, None, "verdict.json has no recognized verdict"
    return raw, payload, None


def build_report(payload, head, base, run_id, repository, gate_stdout, runner=None):
    verdict = payload["verdict"]
    lines = [
        "## API 26 storage probe",
        f"- run: {run_id} ({repository})",
        f"- candidate: `{head or 'unknown'}`",
        f"- base: `{base or 'unknown'}`",
        "",
        f"- verdict: **{verdict}**",
        "- replay: `replay-input.json` is the single gate input; the gate reads no other file",
        "",
    ]
    if isinstance(runner, dict) and "launch" in runner:
        lines.extend([
            f"- runner: status={runner.get('status')} launch={runner.get('launch')} "
            f"polled_seconds={runner.get('polled_seconds')}",
            "- accepted snapshot: `markers.log` and `probe-act-results.txt`, by the byte "
            "lengths and sha256 values in the runner status",
            "",
        ])
    if payload.get("summary"):
        lines.extend(["### Verdict detail", "~~~", *payload["summary"], "~~~", ""])
    failures = payload.get("failures") or []
    if failures:
        lines.extend(["### Gate failures", "~~~",
                      *[f"FAIL {row}" for row in failures], "~~~", ""])
    lines.extend([
        "### Gate stdout (bounded)",
        "~~~",
        gate_stdout[:8192].rstrip(),
        "~~~",
        "",
        "### Diagnostics",
        "`diag-logcat.txt`, `diag-activity-state.txt` and `diag-processes.txt` are bounded",
        "tails kept for a failing run. They are never read by the gate and cannot change",
        "the verdict above.",
        "",
    ])
    return "\n".join(lines).encode("utf-8")


def file_cap(name, body):
    cap = LIMITS[name]
    if len(body) <= cap:
        return body
    marker = f"\n[{name} truncated at {cap} bytes; this is a diagnostic tail]\n".encode()
    return body[:cap - len(marker)] + marker


def verify(receipts, bodies, dir_fd=None):
    """Exact non-follow inventory, per-file caps, total, and the index read back.

    The receipts directory is opened once, without following a link, and every file is
    opened relative to that descriptor and type-checked through the same descriptor, so
    the bytes checked are the bytes bound to the directory that was listed. When the
    caller already holds that descriptor (the packaging path opens it before it captures
    the verdict bytes) it is reused instead of reopened, so the captured bytes and the
    verified bytes belong to the same directory object.
    """
    problems = []
    expected = set(PUBLISHED) | {INDEX}
    owns = dir_fd is None
    if owns:
        try:
            dir_fd = os.open(receipts, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as exc:
            return [f"receipts cannot be opened as a directory without following a link: "
                    f"{type(exc).__name__}: {exc}"]
    try:
        try:
            entries = set(os.listdir(dir_fd))
        except OSError as exc:
            return [f"receipts cannot be listed: {type(exc).__name__}: {exc}"]

        # The exact inventory, not `is_file()`: an extra directory or a symlink is refused,
        # and a symlink that shares an expected name is caught by the regular-file check.
        if entries != expected:
            problems.append(f"inventory is {sorted(show(name) for name in entries)}, "
                            f"not {sorted(expected)}")

        total = 0
        for name in PUBLISHED:
            body = bodies.get(name)
            if body is not None:
                total += len(body)
                if len(body) > LIMITS[name]:
                    problems.append(f"{name} is {len(body)} bytes, over {LIMITS[name]}")
            if name not in entries:
                continue
            disk, problem = read_regular(name, LIMITS[name] + 1, dir_fd)
            if problem:
                problems.append(problem)
            elif body is not None and disk != body:
                problems.append(f"{name} on disk differs from the finalized bytes")

        index_body = bodies.get(INDEX)
        if index_body is None:
            problems.append("the index has no finalized bytes")
        else:
            total += len(index_body)
            if len(index_body) > LIMITS[INDEX]:
                problems.append(f"{INDEX} is {len(index_body)} bytes, over {LIMITS[INDEX]}")
            if INDEX not in entries:
                problems.append(f"{INDEX} is missing from the inventory")
            else:
                disk, problem = read_regular(INDEX, LIMITS[INDEX] + 1, dir_fd)
                if problem:
                    problems.append(problem)
                elif disk != index_body:
                    problems.append(f"{INDEX} on disk differs from the finalized index")
                else:
                    wanted = "\n".join(
                        f"{sha256(bodies[name])}  {len(bodies[name])}  {name}"
                        for name in sorted(PUBLISHED)) + "\n"
                    if disk.decode("utf-8", "replace") != wanted:
                        problems.append(f"{INDEX} does not describe exactly the published bytes")
        if total > TOTAL_LIMIT:
            problems.append(f"receipts total {total} bytes, over {TOTAL_LIMIT}")
    finally:
        if owns:
            os.close(dir_fd)
    return problems


def open_receipts(receipts):
    """Open the published receipts directory once, without following a link."""
    try:
        return os.open(receipts, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW), None
    except OSError as exc:
        return None, (f"receipts cannot be opened as a directory without following a link: "
                      f"{type(exc).__name__}: {exc}")


def checked_snapshot(receipts):
    """Read the published inventory once through a held descriptor and prove it against
    its index. Returns ``({name: bytes}, problems)``; nothing is written or executed.

    This is the bounded, no-follow read the workflow's replay and final-status steps use:
    the input and the two verdict files handed to those steps are the exact bytes the
    artifact's own ``REPORT-MANIFEST.sha256`` describes, not pathname re-reads.
    """
    dir_fd, problem = open_receipts(receipts)
    if problem:
        return None, [problem]
    problems = []
    bodies = {}
    try:
        try:
            entries = set(os.listdir(dir_fd))
        except OSError as exc:
            return None, [f"receipts cannot be listed: {type(exc).__name__}: {exc}"]
        expected = set(PUBLISHED) | {INDEX}
        if entries != expected:
            problems.append(f"inventory is {sorted(show(name) for name in entries)}, "
                            f"not {sorted(expected)}")
        for name in PUBLISHED:
            body, problem = read_regular(name, LIMITS[name] + 1, dir_fd)
            if problem:
                problems.append(problem)
                continue
            if len(body) > LIMITS[name]:
                problems.append(f"{name} is {len(body)} bytes, over {LIMITS[name]}")
            bodies[name] = body
        index_body, problem = read_regular(INDEX, LIMITS[INDEX] + 1, dir_fd)
        if problem:
            problems.append(problem)
        else:
            if len(index_body) > LIMITS[INDEX]:
                problems.append(f"{INDEX} is {len(index_body)} bytes, over {LIMITS[INDEX]}")
            if all(name in bodies for name in PUBLISHED):
                wanted = "\n".join(f"{sha256(bodies[name])}  {len(bodies[name])}  {name}"
                                   for name in sorted(PUBLISHED)) + "\n"
                if index_body.decode("utf-8", "replace") != wanted:
                    problems.append(f"{INDEX} does not describe exactly the published bytes")
            bodies[INDEX] = index_body
        total = sum(len(body) for body in bodies.values())
        if total > TOTAL_LIMIT:
            problems.append(f"receipts total {total} bytes, over {TOTAL_LIMIT}")
    finally:
        os.close(dir_fd)
    return bodies, problems


def replay_main(out):
    """The reviewer's pre-upload replay, decided on checked bytes with a pinned identity.

    The published inventory is read once through a held no-follow descriptor and proven
    against its index; its identity must equal the one the packaging step recorded. Only the
    checked ``replay-input.json`` bytes are written to a fresh directory, the committed
    ``check-results.py`` runs with that directory object as its cwd, and its own process
    status must agree with the verdict it wrote there. Both verdict files must then be
    byte-identical to the checked published bytes, so no shell ``cp``/``open``/``cmp`` by
    name decides the replay.
    """
    receipts = out / "receipts"
    bodies, problems = checked_snapshot(receipts)
    if problems:
        for problem in problems:
            print(f"FAIL {problem}")
        print("replay: the published artifact is not internally consistent; not replaying")
        return 1

    identity, problem = pinned_identity(bodies, "replay")
    if problem:
        print(f"FAIL {problem}")
        return 1

    parent = Path(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir())
    try:
        parent.mkdir(parents=True, exist_ok=True)
        copy = Path(tempfile.mkdtemp(prefix="api26-replay.", dir=str(parent)))
    except OSError as exc:
        print(f"FAIL replay: cannot create a fresh directory: {type(exc).__name__}: {exc}")
        return 1
    dir_fd, problem = open_receipts(copy)
    if problem:
        print(f"FAIL replay: {problem}")
        return 1
    try:
        problem = write_regular("replay-input.json", bodies["replay-input.json"], dir_fd)
        if problem:
            print(f"FAIL replay: cannot write the checked input: {problem}")
            return 1

        proc, problem = run_gate(copy, dir_fd)
        if problem:
            print(f"FAIL replay: {problem}")
            return 1
        # Bounded diagnostics for a failing replay; they are never part of the decision.
        write_regular("replay-stdout.txt", proc.stdout + proc.stderr, dir_fd)

        raw_json, payload, problem = read_verdict(dir_fd)
        if problem:
            print(f"FAIL replay: {problem}")
            return 1
        raw_txt, problem = read_regular("verdict.txt", LIMITS["verdict.txt"] + 1,
                                        dir_fd=dir_fd)
        if problem:
            print(f"FAIL replay: {problem}")
            return 1
    finally:
        os.close(dir_fd)

    wanted = EXIT_FOR[payload["verdict"]]
    if proc.returncode != wanted:
        print(f"FAIL replay: the gate exited {proc.returncode}, documented exit for "
              f"{payload['verdict']} is {wanted}")
        return 1
    if raw_json != bodies["verdict.json"]:
        print("FAIL replay: verdict.json differs from the checked published bytes")
        return 1
    if raw_txt != bodies["verdict.txt"]:
        print("FAIL replay: verdict.txt differs from the checked published bytes")
        return 1
    print(f"replay: verdict {payload['verdict']}, exit {proc.returncode} == {wanted}, "
          "bytes identical to the checked artifact")
    print(f"package sha256: {identity} (pinned)")
    return 0


def final_main(out):
    """Report the final probe status from the checked, identity-pinned verdict bytes.

    ``out`` is the downloaded artifact directory: the readback step extracts the same
    eight files there. Flips the job red exactly when the checked verdict is not PASS,
    without a pathname re-read of ``verdict.json``.
    """
    receipts = out / "receipts"
    bodies, problems = checked_snapshot(receipts)
    if problems:
        for problem in problems:
            print(f"FAIL {problem}")
        return 1
    identity, problem = pinned_identity(bodies, "final")
    if problem:
        print(f"FAIL {problem}")
        return 1
    try:
        payload = json.loads(bodies["verdict.json"].decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        print(f"FAIL final: verdict.json is unusable: {type(exc).__name__}: {exc}")
        return 1
    verdict = payload.get("verdict") if isinstance(payload, dict) else None
    if verdict not in EXIT_FOR:
        print("FAIL final: verdict.json has no recognized verdict")
        return 1
    print(f"package sha256: {identity} (pinned)")
    print(f"probe verdict: {verdict}")
    return 0 if verdict == "PASS" else 1


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("OUT", "."))
    out.mkdir(parents=True, exist_ok=True)
    receipts = out / "receipts"

    # Fresh owned output only: never reuse or delete an existing receipt tree.
    if os.path.lexists(receipts):
        print(f"FAIL receipts: {receipts} already exists; refusing to reuse or delete it")
        print("integrity: INCOMPLETE")
        return 1

    document, errors, refusals = collect(out)
    replay = serialize(document)
    if len(replay) > INPUT_CAP:
        print(f"FAIL replay-input.json is {len(replay)} bytes, over the {INPUT_CAP}-byte cap; "
              "refusing to publish a truncated input")
        print("integrity: INCOMPLETE")
        return 1
    for problem in errors:
        # A missing fact is a verdict failure, but it must also be visible in the log.
        print(f"note: {problem}")
    # A base absence that provenance.txt declares but the output directory contradicts, or
    # an authoritative input that is over its bound, is not a fact the gate can replay.
    # Refuse to package instead of writing a document built from a partial read.
    for problem in refusals:
        print(f"FAIL {problem}")
    if refusals:
        print("integrity: INCOMPLETE")
        return 1

    try:
        receipts.mkdir(parents=True)
    except OSError as exc:
        print(f"FAIL receipts cannot be created: {type(exc).__name__}: {exc}")
        print("integrity: INCOMPLETE")
        return 1

    # Open the one directory object before the gate runs and keep it for every read and
    # write from here on. The gate's cwd is this descriptor (run_gate), so the process exit
    # observed below and the verdict bytes read below belong to the same invocation of the
    # same directory; no pathname is re-resolved after the process exits.
    try:
        dir_fd = os.open(receipts, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as exc:
        print(f"FAIL receipts cannot be opened as a directory without following a link: "
              f"{type(exc).__name__}: {exc}")
        print("integrity: INCOMPLETE")
        return 1
    try:
        problem = write_regular("replay-input.json", replay, dir_fd)
        if problem:
            print(f"FAIL {problem}")
            print("integrity: INCOMPLETE")
            return 1

        # The same executable that a reviewer runs on the downloaded artifact, started in
        # the directory this process holds open; the verdict is read back through that
        # descriptor, not the name.
        proc, problem = run_gate(receipts, dir_fd)
        if problem:
            print(f"FAIL {problem}")
            print("integrity: INCOMPLETE")
            return 1
        gate_stdout = (proc.stdout + proc.stderr).decode("utf-8", "replace")

        verdict_json, payload, problem = read_verdict(dir_fd)
        if problem:
            print(f"FAIL {problem}")
            print(gate_stdout[:8192])
            print("integrity: INCOMPLETE")
            return 1

        # The decision and the process that made it must agree before anything is called
        # upload-safe. An intentional FAIL (exit 1) is a complete artifact; a PASS written
        # by a process that exited 1, or a FAIL written by one that exited 0, is not, even
        # when every byte in the directory matches the index.
        wanted_exit = EXIT_FOR[payload["verdict"]]
        if proc.returncode != wanted_exit:
            print(f"FAIL the gate exited {proc.returncode}, but its machine verdict is "
                  f"{payload['verdict']}, which documents exit {wanted_exit}; "
                  "the artifact is not upload-safe")
            print(gate_stdout[:8192])
            print("integrity: INCOMPLETE")
            return 1

        # The human verdict is captured once, from the same held descriptor, so it is the
        # byte-identical companion of the machine verdict above.
        verdict_txt, problem = read_regular("verdict.txt", LIMITS["verdict.txt"] + 1,
                                            dir_fd=dir_fd)
        if problem:
            print(f"FAIL {problem}")
            print(gate_stdout[:8192])
            print("integrity: INCOMPLETE")
            return 1

        head = document["provenance"].get("pr_head", "")
        base = document["provenance"].get("pr_base", "")
        report = file_cap("report.md", build_report(
            payload, head, base, os.environ.get("GITHUB_RUN_ID", "local"),
            os.environ.get("GITHUB_REPOSITORY", "?"), gate_stdout,
            document.get("runner")))
        diagnostics = {
            "diag-logcat.txt": (
                b"[DIAGNOSTIC: never part of the verdict]\n"
                + tail(out / "runtime/logcat-full.txt", LIMITS["diag-logcat.txt"])),
            "diag-activity-state.txt": (
                b"[DIAGNOSTIC: never part of the verdict]\n"
                + file_cap("diag-activity-state.txt",
                           read_bytes(out / "runtime/dumpsys-activities.txt",
                                      LIMITS["diag-activity-state.txt"]))),
            "diag-processes.txt": (
                b"[DIAGNOSTIC: never part of the verdict]\n"
                + file_cap("diag-processes.txt",
                           read_bytes(out / "runtime/ps.txt", LIMITS["diag-processes.txt"]))),
        }
        # These are the exact bytes the exit was bound to, not a second read of the name.
        decided = {"verdict.json": verdict_json, "verdict.txt": verdict_txt}
        bodies = {
            "replay-input.json": replay,
            **decided,
            "report.md": file_cap("report.md", report),
            **{name: file_cap(name, body) for name, body in diagnostics.items()},
        }

        # Every published byte is final before the index is computed. All writes go through
        # the same held descriptor, so the bytes hashed into the index are the bytes on the
        # object, not bytes looked up again by name.
        for name in PUBLISHED[3:]:
            problem = write_regular(name, bodies[name], dir_fd)
            if problem:
                print(f"FAIL receipts cannot be finalized: {problem}")
                print("integrity: INCOMPLETE")
                return 1
        rows = [f"{sha256(bodies[name])}  {len(bodies[name])}  {name}"
                for name in sorted(PUBLISHED)]
        index = ("\n".join(rows) + "\n").encode("utf-8")
        bodies[INDEX] = index
        problem = write_regular(INDEX, index, dir_fd)
        if problem:
            print(f"FAIL receipts cannot be finalized: {problem}")
            print("integrity: INCOMPLETE")
            return 1

        problems = verify(receipts, bodies, dir_fd=dir_fd)
        print(report.decode("utf-8", "replace"))
        for name in DIAGNOSTICS:
            print(f"diagnostic: {name} {len(bodies[name])} bytes (never part of the verdict)")
        print(f"gate: exit {proc.returncode} == {wanted_exit} for verdict {payload['verdict']}")
        print(f"replay-input.json: {len(replay)} bytes; "
              f"published {sum(len(body) for body in bodies.values())} bytes")
        for problem in problems:
            print(f"FAIL {problem}")
        if problems:
            print("integrity: INCOMPLETE")
            return 1
        record_identity(package_identity(bodies))
        print("integrity: COMPLETE")
        return 0
    finally:
        os.close(dir_fd)


if __name__ == "__main__":
    try:
        argv = sys.argv[1:]
        if argv[:1] == ["--replay"] and len(argv) == 2:
            sys.exit(replay_main(Path(argv[1])))
        if argv[:1] == ["--final"] and len(argv) == 2:
            sys.exit(final_main(Path(argv[1])))
        if any(arg.startswith("--") for arg in argv):
            print("usage: report.py <run out dir> | --replay <run out dir> | "
                  "--final <run out dir>")
            sys.exit(2)
        sys.exit(main())
    except Exception as exc:
        print(f"FAIL report: unexpected error {type(exc).__name__}: {exc}")
        print("integrity: INCOMPLETE")
        sys.exit(1)
