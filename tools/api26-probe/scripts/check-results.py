#!/usr/bin/env python3
"""The one gate for the API 26 Activity probe.

    check-results.py <artifact dir> [--no-write]

The gate has exactly one input: ``<artifact dir>/replay-input.json``. It reads nothing
else -- no checkout, no runtime directory, no environment variable -- so the same bytes
and the same executable decide the hosted run and the downloaded artifact.

The input is a bounded (<= 1 MiB) JSON document. It carries the facts a decision needs:

* ``identity`` -- the seven values measured on the guest;
* ``expected`` -- optional pins (api, abi, fingerprint, sqlite, head, base, pr_number);
  a pin is enforced only when it is a non-empty string;
* ``apk`` -- the checked, built and installed-on-guest digests;
* ``install``, ``package`` -- the bounded install log and the observed package facts;
* ``provenance`` + ``source_bytes`` -- the checkout/head/base attestation and the exact
  bytes it names, so every declared digest is recomputed here. A Kotlin source the pinned
  base does not track is a stated absence, not a digest of emptiness: there is no base
  version to recompute and this file holds no Git objects to re-prove the tree with;
* ``manifest`` + ``fixtures`` -- the generated fixture manifest and the fixture bytes, so
  the manifest is checked against the bytes rather than against a written-down hash;
* ``markers`` -- the Activity lifecycle and build facts as structured fields;
* ``launch`` + ``runner`` + ``marker_log`` -- for format 3 only: the per-launch id, the
  runner's own ``complete`` status, and the exact marker bytes that status describes. A
  document without them is a failure: one DONE is not a completed launch;
* ``results`` + ``done`` -- the exact A-D result bytes and one unambiguous DONE fact.

Format ``api26-probe-replay/2`` is still read so an already published artifact replays to
the same verdict bytes, but it carries no launch identity or runner status and is therefore
never accepted as PASS.

Diagnostics (a logcat tail, the Activity state, the process list) are published next to
the input but are never read here: a diagnostic truncation cannot change the verdict.

The verdict is written as ``verdict.json`` (machine) and ``verdict.txt`` (human). It is
one of PASS, FAIL or INPUT_INVALID. A malformed document is INPUT_INVALID; a document
that parses but whose facts are wrong is FAIL. Neither is a traceback, and a malformed
manifest entry or RESULT record is one bounded failure -- the other cases are still
judged.
"""

import base64
import binascii
import hashlib
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
import markers as markerlib  # the one framing/status implementation, shared with run.sh

FORMAT = "api26-probe-replay/3"
# The format a previously published artifact was written with. It is still replayable so
# the recorded failure keeps its exact bytes, but it has no launch identity and no runner
# status, so it can never become a PASS (see main): an unscoped document decides nothing
# new, it only reproduces what it already said.
LEGACY_FORMAT = "api26-probe-replay/2"
FORMATS = (FORMAT, LEGACY_FORMAT)
VERDICT_FORMAT = "api26-probe-verdict/1"
# The collector and this gate share the 1 MiB cap; the exact bound is documented in
# report.py (exact fixtures, sources, manifest, A-D maximum and bounded install log).
INPUT_CAP = 1024 * 1024
STAMP = re.compile(r"^([0-9a-f]{12})-([0-9a-f]{4})-([0-9a-f]{12})$")
SIDECAR = re.compile(r"^lists\.sqlite-[a-z]+$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
HEX40 = re.compile(r"^[0-9a-f]{40}$")
LAUNCH_ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
DECIMAL = re.compile(r"^0$|^[1-9][0-9]*$")

failures = []


def safe_text(value):
    """Text that always encodes as UTF-8: a lone surrogate becomes a visible escape.

    One malformed string (JSON accepts ``\\ud800``) must not suppress the verdict files or
    the other cases, so every message is made encodable at the point it is recorded.
    """
    return str(value).encode("utf-8", "backslashreplace").decode("utf-8")


def plain(rows):
    return [safe_text(row) for row in rows]


def fail(message):
    failures.append(safe_text(message))


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def decode_b64(value):
    """A declared byte blob; invalid base64 is one bounded failure, not a crash."""
    if not isinstance(value, dict):
        return None
    body = value.get("b64")
    if not isinstance(body, str):
        return None
    try:
        return base64.b64decode(body.encode("ascii"), validate=True)
    except (ValueError, TypeError, binascii.Error, UnicodeEncodeError):
        return None


def blob_bytes(value, what):
    """Decodes a {len, sha256, b64} blob and proves it matches its own declaration."""
    data = decode_b64(value)
    if data is None:
        fail(f"{what}: not a valid base64 blob")
        return None
    if not isinstance(value, dict) or value.get("len") != len(data):
        fail(f"{what}: length does not match its declared len")
        return None
    wanted = value.get("sha256") if isinstance(value, dict) else None
    if not isinstance(wanted, str) or not HEX64.fullmatch(wanted):
        fail(f"{what}: has no sha256")
        return None
    if sha256(data) != wanted:
        fail(f"{what}: bytes do not match their declared sha256")
        return None
    return data


def valid_manifest_case(case, spec):
    """The manifest is data: a wrong shape is a bounded failure, not a gate crash."""
    if not isinstance(spec, dict):
        return f"case {case} is {type(spec).__name__}, not an object"
    files = spec.get("files")
    if not isinstance(files, dict) or not files:
        return f"case {case} has no files object"
    for name, entry in files.items():
        if not isinstance(name, str) or not isinstance(entry, dict):
            return f"case {case} holds a non-object file entry"
        digest = entry.get("sha256")
        length = entry.get("len")
        if not isinstance(digest, str) or not HEX64.fullmatch(digest):
            return f"case {case}/{name} has no sha256"
        if not isinstance(length, int) or isinstance(length, bool) or length < 0:
            return f"case {case}/{name} has no length"
    before = spec.get("before")
    if not isinstance(before, dict):
        return f"case {case} has no before facts"
    tasks = before.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        return f"case {case} has no non-empty before.tasks list"
    for task in tasks:
        if not (isinstance(task, list) and len(task) == 2
                and all(isinstance(part, str) for part in task)):
            return f"case {case} has a before.tasks entry that is not [id, title]"
    if not isinstance(before.get("device"), str):
        return f"case {case} has no before.device"
    if not isinstance(before.get("last_stamp"), str):
        return f"case {case} has no before.last_stamp"
    for key in ("tasks_count", "fields_count", "lists_count"):
        value = before.get(key)
        if not isinstance(value, int) or isinstance(value, bool):
            return f"case {case} has no integer before.{key}"
    title_field = before.get("title_field")
    if title_field is not None and not (
            isinstance(title_field, list) and len(title_field) == 2
            and all(isinstance(part, str) for part in title_field)):
        return f"case {case} has a before.title_field that is not [value, stamp]"
    if not isinstance(spec.get("restricted"), bool):
        return f"case {case} has no restricted flag"
    for key in ("dir_mode", "file_mode"):
        if not isinstance(spec.get(key), str):
            return f"case {case} has no {key}"
    return None


def stamp_key(value):
    match = STAMP.fullmatch(value or "")
    if not match:
        return None
    return int(match.group(1), 16), int(match.group(2), 16), match.group(3)


def exact_snapshot(label, snapshot, expected, mode):
    """Exactly the contract names, bytes, lengths, modes and regular-file types."""
    if not isinstance(snapshot, dict):
        fail(f"{label}: no file snapshot")
        return
    if sorted(snapshot) != sorted(expected):
        fail(f"{label}: holds {sorted(snapshot)}, not exactly {sorted(expected)}")
        return
    for name, entry in expected.items():
        actual = snapshot.get(name) or {}
        if not isinstance(actual, dict):
            fail(f"{label}: {name} is not an object")
            continue
        if actual.get("sha256") != entry["sha256"]:
            fail(f"{label}: {name} bytes differ from the fixture")
        if actual.get("len") != entry["len"]:
            fail(f"{label}: {name} length {actual.get('len')} != {entry['len']}")
        if actual.get("mode") != mode:
            fail(f"{label}: {name} mode {actual.get('mode')} != {mode}")
        if actual.get("type") != "file":
            fail(f"{label}: {name} is not a regular file (type {actual.get('type')!r})")


def check_runner(doc, results_raw, done):
    """A launch-scoped document must carry the runner's own successful status.

    The authoritative input is the exact status bytes the runner wrote, carried in the
    document as ``runner_status``. ``run.sh`` writes them only after it accepted one DONE
    and read the complete, bounded marker log and results file; the collector and this gate
    parse those same bytes with ``markers.parse_status``. The structured ``runner`` copy is
    only cross-checked against them, never trusted on its own. A status that describes some
    other read, or a collected file that changed after the status was written, is a failure.
    A legacy document has no such field and is only replayed for its recorded failure.
    """
    launch = doc.get("launch")
    if not isinstance(launch, str) or not LAUNCH_ID.fullmatch(launch):
        fail("runner: the document has no valid launch id")
        launch = ""
    structured = doc.get("runner")
    raw_value = doc.get("runner_status")
    raw = blob_bytes(raw_value, "runner_status") if isinstance(raw_value, dict) else None
    if raw is None:
        if isinstance(structured, dict) and structured.get("status") != "complete":
            fail(f"runner: the launch status is {structured.get('status')!r}, not 'complete'")
        else:
            fail("runner: the launch status is missing; one DONE is not a completed launch")
        return
    if len(raw) > markerlib.STATUS_MAX:
        fail(f"runner: the launch status is {len(raw)} bytes, over the "
             f"{markerlib.STATUS_MAX}-byte bound")
        return
    status, reason = markerlib.parse_status(raw)
    if status is None:
        fail(f"runner: {reason}")
        return
    if not isinstance(structured, dict):
        fail("runner: the structured launch status is missing")
    elif any(structured.get(name) != status.get(name) for name in markerlib.STATUS_FIELDS):
        fail("runner: the structured launch status does not match the exact status bytes")
    if not launch or status.get("launch") != launch:
        fail("runner: the launch status names a different launch than the document")

    marker_value = doc.get("marker_log")
    marker = blob_bytes(marker_value, "marker_log") if isinstance(marker_value, dict) else None
    if marker is None:
        fail("runner: the authoritative marker log is missing")
    else:
        if int(status["markers_bytes"]) != len(marker):
            fail("runner: markers_bytes does not describe the marker log")
        if status["markers_sha256"] != sha256(marker):
            fail("runner: markers_sha256 does not describe the marker log")

    if results_raw is None:
        return
    if int(status["results_bytes"]) != len(results_raw):
        fail("runner: results_bytes does not describe the results file")
    if status["results_sha256"] != sha256(results_raw):
        fail("runner: results_sha256 does not describe the results file")
    if status.get("done_sha256") != (done or {}).get("sha256"):
        fail("runner: done_sha256 is not the DONE digest of the results file")


def evaluate(doc):
    """All checks; a malformed section fails locally and the rest still run."""

    # ---------------------------------------------------------------- expected pins
    expected = doc.get("expected")
    if expected is None:
        expected = {}
    elif not isinstance(expected, dict):
        fail("expected: is not an object; no pin can be applied")
        expected = {}

    def pin(name):
        value = expected.get(name)
        return value.strip() if isinstance(value, str) else ""

    # ---------------------------------------------------------------- identity
    identity = doc.get("identity")
    if not isinstance(identity, dict):
        fail("identity: is not an object; no measured identity")
        identity = {}
    measured = {}
    for key in ("sdk", "release", "build_id", "fingerprint", "product", "abi", "sqlite"):
        value = identity.get(key)
        measured[key] = value if isinstance(value, str) else ""
        if not isinstance(value, str):
            fail(f"identity: {key} is not a string")
    api = pin("api") or "26"
    abi = pin("abi") or "x86_64"
    if measured["sdk"] != api:
        fail(f"identity: the guest reported API {measured['sdk']!r}, not {api}")
    if measured["abi"] != abi:
        fail(f"identity: the guest ABI is {measured['abi']!r}, not {abi}")
    if not measured["release"]:
        fail("identity: the guest reported no release")
    if not measured["product"]:
        fail("identity: the guest reported no product")
    if not measured["fingerprint"]:
        fail("identity: the guest reported no build fingerprint")
    if not measured["build_id"]:
        fail("identity: the guest reported no build id")
    if not measured["sqlite"]:
        fail("identity: the Activity did not report a SQLite version")
    if pin("fingerprint") and measured["fingerprint"] != pin("fingerprint"):
        fail(f"identity: measured fingerprint {measured['fingerprint']!r} is not the pinned "
             f"{pin('fingerprint')!r}; this run measured a different build")
    if pin("sqlite") and measured["sqlite"] != pin("sqlite"):
        fail(f"identity: measured SQLite {measured['sqlite']!r} on this build, not the pinned "
             f"{pin('sqlite')!r}; a different API 26 image was measured")

    # ---------------------------------------------------------------- APK + install
    apk = doc.get("apk")
    hashes = {}
    if not isinstance(apk, dict):
        fail("apk: is not an object")
        apk = {}
    for part in ("checked", "built", "installed"):
        value = apk.get(part)
        if not isinstance(value, str) or not HEX64.fullmatch(value):
            fail(f"apk: the {part} APK digest is missing or not sha256")
            hashes[part] = ""
        else:
            hashes[part] = value
    if hashes["checked"] and hashes["built"] and hashes["installed"] and \
            not (hashes["checked"] == hashes["built"] == hashes["installed"]):
        fail(f"apk: checked {hashes['checked']}, built {hashes['built']}, "
             f"installed-on-guest {hashes['installed']} are not the same APK")

    install = blob_bytes(doc.get("install"), "install")
    if install is not None:
        try:
            install_text = install.decode("utf-8")
        except UnicodeDecodeError:
            fail("install: the install log is not UTF-8")
            install_text = ""
        if "Success" not in install_text.splitlines():
            fail("apk: the install log does not report Success")

    package = doc.get("package")
    if not isinstance(package, dict):
        fail("package: is not an object")
        package = {}
    path = package.get("path")
    if not isinstance(path, str) or not re.search(r"^package:\S+", path, re.MULTILINE):
        fail("apk: pm path did not resolve the probe package")
    version = package.get("version")
    if not isinstance(version, str):
        fail("apk: the installed package reported no versionName")
    elif not re.fullmatch(r"versionName=\S+", version.strip()):
        fail(f"apk: the installed package version line is malformed: {version!r}")
    elif version.strip() != "versionName=api26-activity":
        fail(f"apk: the installed package version is {version.strip()!r}, not api26-activity")

    # ---------------------------------------------------------------- provenance
    provenance = doc.get("provenance")
    if not isinstance(provenance, dict):
        fail("provenance: is not an object")
        provenance = {}
    fields = {}
    for key in ("checkout", "pr_head", "pr_base", "pr_number", "merge_candidate"):
        value = provenance.get(key)
        if isinstance(value, str) and value:
            fields[key] = value
        else:
            fail(f"provenance: {key} is missing")
    for key in ("checkout", "pr_head", "pr_base"):
        if fields.get(key) and not HEX40.fullmatch(fields[key]):
            fail(f"provenance: {key} {fields[key]!r} is not a 40-character commit sha")
    if fields.get("checkout") and fields.get("pr_head") and \
            fields["checkout"] != fields["pr_head"]:
        fail(f"provenance: the checkout {fields['checkout']} is not the head {fields['pr_head']}")
    if fields.get("pr_base") and fields.get("pr_head") and fields["pr_base"] == fields["pr_head"]:
        fail("provenance: the head and the base are the same commit")
    if fields.get("pr_number") != "509":
        fail(f"provenance: pull request {fields.get('pr_number')!r} is not the draft #509 target")
    if pin("pr_number") and pin("pr_number") != "509":
        fail(f"expected: the pinned pull request {pin('pr_number')!r} is not the draft #509 target")
    if pin("pr_number") and fields.get("pr_number") and \
            fields["pr_number"] != pin("pr_number"):
        fail(f"provenance: the receipt's pull request {fields['pr_number']} is not the pinned "
             f"{pin('pr_number')}")
    if fields.get("merge_candidate") not in (None, "none") and \
            fields.get("merge_candidate") == fields.get("checkout"):
        fail("provenance: the checkout is the synthetic merge commit, not the head")
    if pin("head") and fields.get("pr_head") and fields["pr_head"] != pin("head"):
        fail(f"provenance: the receipt head {fields['pr_head']} is not the pinned {pin('head')}")
    if pin("base") and fields.get("pr_base") and fields["pr_base"] != pin("base"):
        fail(f"provenance: the receipt base {fields['pr_base']} is not the pinned {pin('base')}")

    # Every declared source digest is recomputed from the source bytes in this bundle.
    declared = provenance.get("files")
    if not isinstance(declared, dict):
        fail("provenance: no files object with the attested hashes")
        declared = {}
    sources = doc.get("source_bytes")
    if not isinstance(sources, dict):
        fail("provenance: no source bytes to recompute")
        sources = {}

    def source_blob(path, what):
        return blob_bytes(sources.get(path), what)

    def git_blob_id(data):
        """The blob id git itself would assign to these exact bytes."""
        return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()

    for name in ("NativeStore.kt", "LogicalClock.kt"):
        row = declared.get(name)
        if not isinstance(row, dict):
            fail(f"provenance: {name} is not attested")
            continue
        head_sha = row.get("head_sha256")
        copy_sha = row.get("copy_sha256")
        base_sha = row.get("base_sha256")
        blob_id = row.get("git_blob")
        size = row.get("bytes")
        absent = row.get("base_absent")
        if absent is not None and absent is not True:
            fail(f"provenance: {name} base_absent is {absent!r}, not 1")
        if not isinstance(head_sha, str) or not HEX64.fullmatch(head_sha):
            fail(f"provenance: {name} head_sha256 is malformed")
        if not isinstance(copy_sha, str) or not HEX64.fullmatch(copy_sha):
            fail(f"provenance: {name} copy_sha256 is malformed")
        if not isinstance(blob_id, str) or not HEX40.fullmatch(blob_id):
            fail(f"provenance: {name} git_blob is malformed")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            fail(f"provenance: {name} bytes is malformed")
        head = source_blob(f"android/app/src/main/java/org/evsyukov/lists/{name}",
                           f"provenance: source {name}")
        copy = source_blob(f"tools/api26-probe/app/src/main/java/org/evsyukov/lists/{name}",
                           f"provenance: compiled copy {name}")
        # An absent key is an absent base version, not a malformed blob: only bytes that were
        # actually carried are decoded, so a stated absence reports its own reason below.
        base_key = f"base:android/app/src/main/java/org/evsyukov/lists/{name}"
        base = (source_blob(base_key, f"provenance: base source {name}")
                if base_key in sources else None)
        if head is not None:
            if isinstance(head_sha, str) and sha256(head) != head_sha:
                fail(f"provenance: the checkout's {name} differs from the receipt")
            if isinstance(size, int) and len(head) != size:
                fail(f"provenance: the checkout's {name} is {len(head)} bytes, not {size}")
            if isinstance(blob_id, str) and git_blob_id(head) != blob_id:
                fail(f"provenance: the checkout's {name} git blob is "
                     f"{git_blob_id(head)}, not the receipt's {blob_id}")
        if absent is True:
            # #509 adds this file, so the pinned base may not track it at all. The receipt
            # records the `git ls-tree <base> -- <path>` answer taken at collection; this
            # gate has no base objects and cannot re-prove a missing tree entry, so it
            # checks the statement's consistency: the absence names the same base commit as
            # the attestation, and it carries neither a base digest nor base bytes. It is
            # never filled in from the head.
            if base_sha is not None:
                fail(f"provenance: {name} states a base absence and a base_sha256")
            commit = row.get("base_commit")
            if not isinstance(commit, str) or not HEX40.fullmatch(commit):
                fail(f"provenance: {name} base absence names no base commit")
            elif commit != fields.get("pr_base"):
                fail(f"provenance: {name} base absence is recorded against {commit}, "
                     f"not the attested base {fields.get('pr_base')}")
            if base is not None:
                fail(f"provenance: {name} states a base absence and carries base bytes")
        else:
            if not isinstance(base_sha, str) or not HEX64.fullmatch(base_sha):
                fail(f"provenance: {name} base_sha256 is malformed")
            if base is None:
                fail(f"provenance: the base {name} bytes are missing; "
                     "cannot verify base_sha256")
            elif not base:
                fail(f"provenance: the base {name} is empty; a declared base blob must "
                     "be nonempty")
            elif isinstance(base_sha, str) and sha256(base) != base_sha:
                fail(f"provenance: the base {name} differs from the receipt's base_sha256")
        if copy is not None and isinstance(copy_sha, str) and sha256(copy) != copy_sha:
            fail(f"provenance: the compiled copy of {name} differs from the receipt")
        if isinstance(head_sha, str) and isinstance(copy_sha, str) and head_sha != copy_sha:
            fail(f"provenance: the compiled {name} is not the head's {name}")

    row = declared.get("core/src/db.rs")
    if not isinstance(row, dict):
        fail("provenance: core/src/db.rs is not attested")
    else:
        head_sha = row.get("head_sha256")
        base_sha = row.get("base_sha256")
        blob_id = row.get("git_blob")
        if "base_absent" in row:
            # The core file predates the branch; an absence claim for it is not a fact this
            # probe may attest, so it is refused instead of being read as a verified base.
            fail("provenance: core/src/db.rs declares a base absence; the pinned base "
                 "must track it")
        if not isinstance(head_sha, str) or not HEX64.fullmatch(head_sha):
            fail("provenance: core/src/db.rs head_sha256 is malformed")
        if not isinstance(base_sha, str) or not HEX64.fullmatch(base_sha):
            fail("provenance: core/src/db.rs base_sha256 is malformed")
        if not isinstance(blob_id, str) or not HEX40.fullmatch(blob_id):
            fail("provenance: core/src/db.rs git_blob is malformed")
        head = source_blob("core/src/db.rs", "provenance: source core/src/db.rs")
        base = source_blob("base:core/src/db.rs", "provenance: base source core/src/db.rs")
        if head is not None:
            if isinstance(head_sha, str) and sha256(head) != head_sha:
                fail("provenance: core/src/db.rs differs from the receipt")
            if isinstance(blob_id, str) and git_blob_id(head) != blob_id:
                fail(f"provenance: core/src/db.rs git blob is {git_blob_id(head)}, "
                     f"not the receipt's {blob_id}")
        if base is None:
            fail("provenance: the base core/src/db.rs bytes are missing; "
                 "cannot verify base_sha256")
        elif not base:
            fail("provenance: the base core/src/db.rs is empty; a declared base blob must "
                 "be nonempty")
        elif isinstance(base_sha, str) and sha256(base) != base_sha:
            fail("provenance: the base core/src/db.rs differs from the receipt's base_sha256")

    row = declared.get("tools/api26-probe/api26_fixtures.rs")
    if not isinstance(row, dict):
        fail("provenance: tools/api26-probe/api26_fixtures.rs is not attested")
    else:
        wanted = row.get("template_sha256")
        if not isinstance(wanted, str) or not HEX64.fullmatch(wanted):
            fail("provenance: tools/api26-probe/api26_fixtures.rs template_sha256 is malformed")
        data = source_blob("tools/api26-probe/api26_fixtures.rs",
                           "provenance: source tools/api26-probe/api26_fixtures.rs")
        if data is not None and isinstance(wanted, str) and sha256(data) != wanted:
            fail("provenance: tools/api26-probe/api26_fixtures.rs differs from the receipt")

    # ---------------------------------------------------------------- manifest
    manifest = {}
    cases = {}
    manifest_raw = blob_bytes(doc.get("manifest"), "manifest")
    if manifest_raw is not None:
        try:
            loaded = json.loads(manifest_raw.decode("utf-8"))
        except RecursionError:
            fail("fixtures: the generated manifest cannot be parsed: RecursionError: "
                 "nesting too deep")
            loaded = None
        except UnicodeDecodeError as exc:
            fail(f"fixtures: the generated manifest is not UTF-8: {exc}")
            loaded = None
        except ValueError as exc:
            fail(f"fixtures: the generated manifest cannot be parsed: {type(exc).__name__}: {exc}")
            loaded = None
        if loaded is not None:
            if not isinstance(loaded, dict):
                fail(f"fixtures: the generated manifest root is {type(loaded).__name__}, "
                     "not an object")
            else:
                manifest = loaded
                raw_cases = manifest.get("cases")
                if not isinstance(raw_cases, dict):
                    if raw_cases is not None:
                        fail(f"fixtures: the manifest cases are {type(raw_cases).__name__}, "
                             "not an object")
                else:
                    for case in "ABCD":
                        if case not in raw_cases:
                            continue
                        problem = valid_manifest_case(case, raw_cases[case])
                        if problem:
                            fail(f"fixtures: malformed manifest entry: {problem}")
                        else:
                            cases[case] = raw_cases[case]
                    extra = sorted(set(raw_cases) - set("ABCD"))
                    if extra:
                        fail(f"fixtures: the manifest names unexpected cases {extra}")

    # ---------------------------------------------------------------- fixtures
    fixtures = doc.get("fixtures")
    if not isinstance(fixtures, dict):
        fail("fixtures: no fixture bytes")
        fixtures = {}
    violations = doc.get("fixture_violations")
    if violations is None:
        violations = []
    if not isinstance(violations, list) or not all(isinstance(v, str) for v in violations):
        fail("fixtures: fixture_violations is not a list of strings")
        violations = []
    for violation in violations:
        fail(f"fixtures: the harness met a non-regular fixture entry: {violation}")

    present = {}
    for key, entry in fixtures.items():
        if not isinstance(key, str) or "/" not in key:
            fail(f"fixtures: {key!r} is not a <case>/<name> key")
            continue
        case, _, name = key.partition("/")
        if case not in "ABCD" or not name or "/" in name or name in (".", ".."):
            fail(f"fixtures: {key!r} is not a <case>/<name> key")
            continue
        data = blob_bytes(entry, f"fixtures: {key}")
        if data is None:
            continue
        present[key] = data

    for case, spec in cases.items():
        wanted = spec["files"]
        got = {key.split("/", 1)[1] for key in present if key.startswith(case + "/")}
        if got != set(wanted):
            fail(f"fixtures: case {case} holds {sorted(got)}, not exactly {sorted(wanted)}")
        for name, entry in wanted.items():
            data = present.get(f"{case}/{name}")
            if data is None:
                continue
            if len(data) != entry["len"] or sha256(data) != entry["sha256"]:
                fail(f"fixtures: {case}/{name} changed after the manifest was written")
    for key in present:
        case = key.split("/", 1)[0]
        if case in cases and key.split("/", 1)[1] not in cases[case]["files"]:
            fail(f"fixtures: {key} is not described by the manifest")

    def before(case, key, default=None):
        spec = cases.get(case)
        facts = spec.get("before") if isinstance(spec, dict) else None
        return facts.get(key, default) if isinstance(facts, dict) else default

    for case in ("A", "B", "C", "D"):
        if case not in cases:
            fail(f"fixtures: case {case} is missing or malformed")
    if all(case in cases for case in "ABCD"):
        a_tasks = before("A", "tasks")
        b_tasks = before("B", "tasks")
        if not isinstance(a_tasks, list) or not isinstance(b_tasks, list) or len(a_tasks) != 1:
            fail("fixtures: case A must hold exactly one task")
        elif len(b_tasks) != 2 or [task for task in b_tasks if task in a_tasks] != a_tasks:
            fail(f"fixtures: case B is not case A plus one WAL-only task: {a_tasks} -> {b_tasks}")
        else:
            wal_only = [task for task in b_tasks if task not in a_tasks]
            if manifest.get("wal_only_task") != wal_only[0]:
                fail(f"fixtures: the manifest names {manifest.get('wal_only_task')!r}, "
                     f"not the WAL-only task {wal_only[0]!r}")
        if before("C", "tasks") != a_tasks:
            fail("fixtures: case C does not hold case A's tasks")
        if before("D", "tasks") != b_tasks:
            fail("fixtures: case D does not hold case B's tasks")
        b_files = cases["B"]["files"]
        d_files = cases["D"]["files"]
        for name, entry in b_files.items():
            other = d_files.get(name)
            if not isinstance(other, dict) or other.get("sha256") != entry.get("sha256"):
                fail(f"fixtures: D/{name} is not byte-identical to B/{name}")
        b_main = b_files.get("lists.sqlite")
        a_main = cases["A"]["files"].get("lists.sqlite")
        if not isinstance(b_main, dict) or not isinstance(a_main, dict) or \
                b_main.get("sha256") != a_main.get("sha256"):
            fail("fixtures: B's main file differs from A, so its second task is not WAL-only")
        for case in "ABCD":
            key = stamp_key(before(case, "last_stamp"))
            if not key:
                fail(f"fixtures: case {case} last_stamp {before(case, 'last_stamp')!r} "
                     "is not a stamp")
            elif key[2] != before(case, "device"):
                fail(f"fixtures: case {case} last_stamp names a different device")
            expected_dir = "0500" if cases[case]["restricted"] else "0700"
            expected_file = "0400" if cases[case]["restricted"] else "0600"
            if cases[case]["dir_mode"] != expected_dir or cases[case]["file_mode"] != expected_file:
                fail(f"fixtures: case {case} does not declare the contract modes")

    # ---------------------------------------------------------------- markers
    # For a launch-scoped v3 document the exact marker bytes are authoritative: every
    # scoped field and the DONE row are recomputed from them with the shared parser. The
    # structured ``markers``/``done`` copies are only a redundant projection and must match;
    # a document with a valid digest but no scoped DONE cannot borrow one from a copy. The
    # legacy v2 document has no marker bytes and keeps its recorded structured failure.
    launch = doc.get("launch") if isinstance(doc.get("launch"), str) else ""
    authority = None
    if doc.get("format") == FORMAT:
        marker_value = doc.get("marker_log")
        marker_bytes = (blob_bytes(marker_value, "marker_log")
                        if isinstance(marker_value, dict) else None)
        if marker_bytes is None:
            fail("markers: the authoritative marker log is missing")
        elif len(marker_bytes) > markerlib.MAX_BYTES:
            fail(f"markers: the marker log is {len(marker_bytes)} bytes, over the "
                 f"{markerlib.MAX_BYTES}-byte bound")
            marker_bytes = None
        if marker_bytes is not None:
            authority = markerlib.parse(marker_bytes, launch)
            if authority["done_rows"] != 1:
                fail("markers: expected exactly one DONE for this launch, "
                     f"found {authority['done_rows']}")
            structured = doc.get("markers")
            if structured != authority["markers"]:
                fail("markers: the structured marker fields do not match the exact "
                     "marker-log bytes")
            auth_done = authority["done"]
            structured_done = doc.get("done") if isinstance(doc.get("done"), dict) else None
            if auth_done is None:
                if structured_done is not None and structured_done.get("ok") is True:
                    fail("markers: a structured DONE claims ok=true but the exact marker "
                         "log has no DONE")
            elif structured_done != auth_done:
                fail("markers: the structured DONE does not match the exact marker-log bytes")
    marker_facts = authority["markers"] if authority is not None else doc.get("markers")
    if not isinstance(marker_facts, dict):
        fail("markers: is not an object; the Activity markers are missing")
        marker_facts = {}
    if marker_facts.get("on_create") is not True:
        fail("markers: API26ACT_ACTIVITY onCreate is missing")
    if marker_facts.get("on_start") is not True:
        fail("markers: API26ACT_ACTIVITY onStart is missing")
    marker_sdk = marker_facts.get("sdk_int")
    if not isinstance(marker_sdk, str) or not marker_sdk:
        fail("markers: android_sdk_int is missing")
    elif marker_sdk != measured["sdk"]:
        fail(f"markers: the Activity logged SDK {marker_sdk}, the guest reported {measured['sdk']}")
    marker_fingerprint = marker_facts.get("fingerprint")
    if not isinstance(marker_fingerprint, str) or not marker_fingerprint:
        fail("markers: build_fingerprint is missing")
    elif marker_fingerprint != measured["fingerprint"]:
        fail("markers: the Activity's fingerprint is not the guest's getprop fingerprint")
    files_dir = marker_facts.get("files_dir")
    if not isinstance(files_dir, str) or not re.search(
            r"^/data/(user/0|data)/org\.evsyukov\.lists\.probe/files", files_dir):
        fail("markers: the probe did not run in an app-private directory")
    marker_sqlite = marker_facts.get("sqlite")
    if not isinstance(marker_sqlite, str) or not marker_sqlite:
        fail("markers: sqlite_version is missing")
    elif marker_sqlite != measured["sqlite"]:
        fail("markers: the SQLite version in the Activity log is not the recorded one")

    # ---------------------------------------------------------------- results + DONE
    # The 64 KiB results bound is a property of the launch-scoped v3 pipeline: run.sh,
    # the collector and this gate all enforce it on the exact bytes of one launch. The
    # legacy v2 format carries no launch and is replayed only so its recorded failure keeps
    # its exact bytes, so the new bound is not applied to it: an old input over 64 KiB but
    # under the shared 1 MiB input cap must keep the failure reasons it had, not gain a
    # cap failure it never had. (A v2 document can never become PASS regardless.)
    results_raw = blob_bytes(doc.get("results"), "results")
    if (doc.get("format") == FORMAT and results_raw is not None
            and len(results_raw) > markerlib.RESULTS_MAX):
        fail(f"results: the results file is {len(results_raw)} bytes, over the "
             f"{markerlib.RESULTS_MAX}-byte bound")
        results_raw = None
    done = authority["done"] if authority is not None else doc.get("done")
    if not isinstance(done, dict):
        fail("markers: DONE is missing or not an object")
        done = {}
    ok = done.get("ok")
    if ok is not True:
        fail("markers: the Activity did not report DONE ok=true")
    done_sha = done.get("sha256")
    if not isinstance(done_sha, str) or not HEX64.fullmatch(done_sha):
        fail("markers: DONE carries no results sha256")
    elif results_raw is not None and done_sha != sha256(results_raw):
        fail("runtime: the results bytes differ from the sha256 in DONE")

    # A launch-scoped document must also prove the runner completed. The legacy format has
    # no such field; it is only replayed for its recorded failure (see main), never accepted.
    if doc.get("format") == FORMAT:
        check_runner(doc, results_raw, done)

    # Parse one RESULT record per line. A malformed line or a non-UTF-8 byte in one
    # case's record is a bounded failure for that case only; the other three records
    # are still read and judged, so one bad case cannot suppress intact A-D.
    records = {}
    broken = set()
    prefixes = {f"RESULT {case} ".encode("ascii"): case for case in "ABCD"}
    for raw_line in (results_raw or b"").split(b"\n"):
        case = None
        for prefix, letter in prefixes.items():
            if raw_line.startswith(prefix):
                case = letter
                break
        if case is None:
            continue
        if case in records or case in broken:
            fail(f"results: case {case} appears twice")
            continue
        try:
            text = raw_line.decode("utf-8")
        except UnicodeDecodeError:
            fail(f"results: case {case} record is not UTF-8")
            broken.add(case)
            continue
        payload = text[len(f"RESULT {case} "):].strip()
        try:
            record = json.loads(payload)
        except RecursionError:
            fail(f"results: case {case} is not JSON (nesting too deep)")
            broken.add(case)
            continue
        except ValueError:
            fail(f"results: case {case} is not JSON")
            broken.add(case)
            continue
        if not isinstance(record, dict):
            fail(f"results: case {case} is not a JSON object")
            broken.add(case)
            continue
        records[case] = record
    for case in "ABCD":
        if case not in records and case not in broken:
            fail(f"results: case {case} is missing")

    # ---------------------------------------------------------------- case outcomes
    title = manifest.get("rename_title", "") if isinstance(manifest, dict) else ""
    target_id = manifest.get("target_id") if isinstance(manifest, dict) else None
    for case in "ABCD":
        record = records.get(case)
        if not isinstance(record, dict):
            continue
        try:
            check_case(case, record, cases.get(case), title, target_id)
        except (TypeError, ValueError, KeyError, RecursionError) as exc:
            # A pathological record is one bounded failure; the other cases still run.
            fail(f"case {case}: unreadable record ({type(exc).__name__}: {exc})")


def check_case(case, record, spec, title, target_id):
    rename = record.get("rename")
    if not isinstance(rename, dict):
        fail(f"case {case}: the rename outcome is not an object")
        return
    got = rename.get("result")
    restricted = spec["restricted"] if isinstance(spec, dict) else record.get("restricted")
    if not isinstance(restricted, bool):
        restricted = (case == "D")
    expected_result = "refused" if restricted else "accepted"
    if got != expected_result:
        error = rename.get("error")
        detail = ""
        if isinstance(error, dict) and "class" in error:
            detail = f" ({error['class']}: {error.get('message', '?')})"
        fail(f"case {case}: rename was {got!r}, expected {expected_result}{detail}")
    if record.get("fixture_sha_ok") is not True:
        fail(f"case {case}: the extracted fixture did not match its manifest hash")
    if record.get("type_violations"):
        fail(f"case {case}: the harness met a non-regular fixture entry: "
             f"{record.get('type_violations')}")
    logical = record.get("logical_after_readback")
    if not isinstance(logical, dict):
        fail(f"case {case}: logical_after_readback is not an object")
        return
    if logical.get("error"):
        fail(f"case {case}: the post-rename readback failed: {logical['error']}")
        return
    if logical.get("schema_version") != "2" or logical.get("derived_version") != "5":
        fail(f"case {case}: the store is no longer schema 2/5")
    if logical.get("integrity") != "ok":
        fail(f"case {case}: integrity_check said {logical.get('integrity')}")
    if not logical.get("journal_mode"):
        fail(f"case {case}: the post-rename readback did not report a journal mode")
    if not spec:
        return

    files_before = record.get("files_before")
    if not isinstance(files_before, dict):
        fail(f"case {case}: files_before is not an object")
        files_before = {}
    exact_snapshot(f"case {case}: fixture before the call", files_before,
                   spec["files"], spec["file_mode"])
    if record.get("dir_mode_before") != spec["dir_mode"]:
        fail(f"case {case}: dir_mode_before {record.get('dir_mode_before')} "
             f"!= {spec['dir_mode']}")
    promised = spec["before"]
    self_reported = record.get("expected_logical_before")
    if self_reported is not None and self_reported != promised:
        fail(f"case {case}: the Activity's manifest facts differ from the fixture manifest")
    if logical.get("device") != promised.get("device"):
        fail(f"case {case}: the store's device changed")
    for field in ("tasks_count", "fields_count", "lists_count"):
        if str(logical.get(field)) != str(promised.get(field)):
            fail(f"case {case}: {field} {logical.get(field)} != {promised.get(field)}")

    last_before = stamp_key(promised.get("last_stamp"))
    last_after = stamp_key(logical.get("last_stamp"))
    if not last_after:
        fail(f"case {case}: last_stamp {logical.get('last_stamp')!r} is not a stamp")
    elif last_after[2] != promised.get("device"):
        fail(f"case {case}: the raised stamp names a different device")
    if restricted:
        if last_after and last_before and last_after != last_before:
            fail("case D: the refusal advanced the clock")
    elif last_after and last_before and not (last_after > last_before):
        fail(f"case {case}: the accepted rename did not advance the clock "
             f"{promised.get('last_stamp')} -> {logical.get('last_stamp')}")

    expected_tasks = promised.get("tasks", [])
    if not restricted:
        expected_tasks = [[task[0], title if task[0] == target_id else task[1]]
                          for task in expected_tasks]
    logical_tasks = logical.get("tasks")
    if not isinstance(logical_tasks, list):
        fail(f"case {case}: the store's tasks are not a list")
        logical_tasks = []
    if logical_tasks != expected_tasks:
        fail(f"case {case}: the store's tasks are {logical_tasks}, "
             f"expected {expected_tasks}")

    if restricted:
        after_restricted = record.get("files_after_restricted")
        if not isinstance(after_restricted, dict):
            fail("case D: files_after_restricted is not an object")
            after_restricted = {}
        if record.get("dir_mode_after_restricted") != spec["dir_mode"]:
            fail(f"case D: dir_mode_after_restricted "
                 f"{record.get('dir_mode_after_restricted')} != {spec['dir_mode']}")
        exact_snapshot("case D: refusal before the harness restored the modes",
                       after_restricted, spec["files"], spec["file_mode"])
        files_after = record.get("files_after")
        if not isinstance(files_after, dict):
            fail("case D: files_after is not an object")
            files_after = {}
        if record.get("dir_mode_after") != "0700":
            fail(f"case D: the harness did not restore the directory mode: "
                 f"{record.get('dir_mode_after')}")
        exact_snapshot("case D: after restoring the modes", files_after,
                       spec["files"], "0600")
    else:
        if record.get("dir_mode_after") != spec["dir_mode"]:
            fail(f"case {case}: the rename changed the directory mode to "
                 f"{record.get('dir_mode_after')}")
        files_after = record.get("files_after")
        if not isinstance(files_after, dict):
            fail(f"case {case}: files_after is not an object")
            files_after = {}
        if "lists.sqlite" not in files_after:
            fail(f"case {case}: the rename removed lists.sqlite")
        elif not isinstance(files_after["lists.sqlite"], dict) or \
                files_after["lists.sqlite"].get("mode") != spec["file_mode"]:
            fail(f"case {case}: the rename changed lists.sqlite's mode to "
                 f"{files_after['lists.sqlite'].get('mode')}")
        for name in spec["files"]:
            if name == "lists.sqlite" or name not in files_after:
                continue
            entry = files_after[name]
            if not isinstance(entry, dict) or entry.get("mode") != spec["file_mode"]:
                fail(f"case {case}: the rename changed {name}'s mode to "
                     f"{entry.get('mode') if isinstance(entry, dict) else entry}")
        removed_names = sorted(set(files_before) - set(files_after))
        created_names = sorted(set(files_after) - set(files_before))
        for name in removed_names:
            if not SIDECAR.match(name):
                fail(f"case {case}: the rename removed the non-sidecar {name}")
        for name in created_names:
            if not SIDECAR.match(name):
                fail(f"case {case}: the rename created a non-sidecar file {name}")
        # A successful readback must be of regular files: a symlink or another entry in
        # the after-snapshot is not the store the gate is measuring.
        for name, entry in files_after.items():
            if not isinstance(entry, dict) or entry.get("type") != "file":
                fail(f"case {case}: the readback reports {name} as "
                     f"{entry.get('type') if isinstance(entry, dict) else entry}, "
                     "not a regular file")

    source_after = record.get("source_after_readback")
    if not isinstance(source_after, dict) or not source_after:
        fail(f"case {case}: the source was not snapshotted after the readback")
        source_after = None
    elif source_after.get("dir_mode") != record.get("dir_mode_after") or \
            source_after.get("files") != record.get("files_after"):
        fail(f"case {case}: the readback changed the store, not only its copy")
    if restricted and source_after:
        if source_after.get("dir_mode") != "0700":
            fail("case D: the restored directory mode changed after the readback")
        exact_snapshot("case D: source after the readback",
                       source_after.get("files", {}), spec["files"], "0600")

    if not restricted:
        field = logical.get("title_field")
        if not isinstance(field, dict):
            field = {}
        try:
            stored = json.loads(field.get("value", ""))
        except (ValueError, TypeError, RecursionError):
            stored = None
        if stored != title:
            fail(f"case {case}: the title register holds {stored!r}, not {title!r}")
        if field.get("stamp") != logical.get("last_stamp"):
            fail(f"case {case}: the title register's stamp is not the raised stamp")
    undo_scope = record.get("undo_scope")
    fields_after = undo_scope.get("fields_count_after") if isinstance(undo_scope, dict) else None
    if str(fields_after) != str(promised.get("fields_count")):
        fail(f"case {case}: undo scope saw a different fields count")


def verdict_bytes(verdict, failures, summary):
    payload = {
        "format": VERDICT_FORMAT,
        "verdict": verdict,
        "failures": plain(failures),
        "summary": plain(summary),
    }
    return (json.dumps(payload, sort_keys=True, separators=(",", ":"),
                       ensure_ascii=True) + "\n").encode("ascii")


def verdict_text(verdict, failures, summary):
    lines = [f"verdict: {verdict}"]
    if failures:
        lines.append(f"failures: {len(failures)}")
        lines.extend(f"FAIL {message}" for message in plain(failures))
    else:
        lines.extend(plain(summary))
    return (safe_text("\n".join(lines)) + "\n").encode("utf-8")


def write_verdict(directory, verdict, summary):
    directory = Path(directory)
    body = verdict_bytes(verdict, failures, summary)
    text = verdict_text(verdict, failures, summary)
    try:
        (directory / "verdict.json").write_bytes(body)
        (directory / "verdict.txt").write_bytes(text)
    except (OSError, UnicodeError) as exc:
        print(safe_text(f"FAIL verdict: cannot write {directory}: {type(exc).__name__}: {exc}"))
        return False
    return True


def load(raw):
    """Returns (document, problem). A problem is a bounded INPUT_INVALID reason."""
    if len(raw) > INPUT_CAP:
        return None, f"replay-input.json is {len(raw)} bytes, over the {INPUT_CAP}-byte cap"
    try:
        document = json.loads(raw.decode("utf-8"))
    except RecursionError:
        return None, "replay-input.json cannot be parsed: RecursionError: nesting too deep"
    except UnicodeDecodeError as exc:
        return None, f"replay-input.json is not UTF-8: {exc}"
    except ValueError as exc:
        return None, f"replay-input.json is not JSON: {type(exc).__name__}: {exc}"
    if not isinstance(document, dict):
        return None, f"replay-input.json root is {type(document).__name__}, not an object"
    if document.get("format") not in FORMATS:
        return None, (f"replay-input.json has no supported format "
                      f"({FORMAT!r} or {LEGACY_FORMAT!r})")
    return document, None


def legacy_reason(document):
    """Why a legacy document can never be a PASS, or ``None`` for a current one.

    The v2 format predates the launch id and the runner status: it cannot prove that the
    bytes it carries belong to one completed launch, so it decides nothing new. It stays
    readable only so an already published failure replays to the same verdict bytes.
    """
    if document.get("format") == LEGACY_FORMAT:
        return ("legacy: api26-probe-replay/2 has no launch-scoped runner status; "
                "such a document is replayed for its recorded failure only")
    return None


def summary_lines(document):
    identity = document.get("identity") if isinstance(document.get("identity"), dict) else {}
    rows = [
        "gate: A/B/C accepted, D refused without a new file or a changed byte",
        f"identity: sdk={identity.get('sdk')} abi={identity.get('abi')} "
        f"release={identity.get('release')} build_id={identity.get('build_id')} "
        f"product={identity.get('product')} fingerprint={identity.get('fingerprint')} "
        f"sqlite={identity.get('sqlite')}",
    ]
    return rows


def main():
    args = [arg for arg in sys.argv[1:] if not arg.startswith("--")]
    no_write = "--no-write" in sys.argv[1:]
    if len(args) != 1:
        print("usage: check-results.py <artifact dir> [--no-write]", file=sys.stderr)
        return 2
    directory = Path(args[0])
    path = directory / "replay-input.json"
    try:
        with open(path, "rb") as handle:
            raw = handle.read(INPUT_CAP + 1)
    except OSError as exc:
        failures.append(f"replay-input.json cannot be read: {type(exc).__name__}: {exc}")
        if not no_write:
            write_verdict(directory, "INPUT_INVALID", [])
        print(safe_text(f"verdict: INPUT_INVALID\nFAIL {failures[-1]}"))
        return 2

    document, problem = load(raw)
    if problem or document is None:
        problem = problem or "replay-input.json could not be loaded"
        failures.append(problem)
        if not no_write:
            write_verdict(directory, "INPUT_INVALID", [])
        print(safe_text(f"verdict: INPUT_INVALID\nFAIL {problem}"))
        return 2

    try:
        evaluate(document)
    except Exception as exc:  # an internal error is a FAIL, never a bare traceback
        failures.append(f"gate: unexpected error {type(exc).__name__}: {exc}")

    # A legacy document carries no launch identity and no runner status. It is replayed so
    # its recorded failure keeps its exact bytes, but it can never be turned into a PASS:
    # an unscoped input has no way to prove this launch completed.
    if not failures:
        reason = legacy_reason(document)
        if reason:
            fail(reason)

    verdict = "FAIL" if failures else "PASS"
    summary = summary_lines(document) if not failures else []
    if not no_write and not write_verdict(directory, verdict, summary):
        return 2
    if failures:
        print(safe_text(f"verdict: FAIL\n" + "\n".join(f"FAIL {row}" for row in failures)))
        print(f"gate: {len(failures)} failure(s)")
        return 1
    print(safe_text("verdict: PASS\n" + "\n".join(summary)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
