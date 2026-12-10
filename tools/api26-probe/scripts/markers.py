#!/usr/bin/env python3
"""The one parser for the Activity's launch-scoped log lines.

    markers.py --accept <log> <launch-id>

``run.sh`` runs ``--accept`` before it writes ``runner-status.txt``, and ``report.py``
imports ``parse`` to build ``markers``/``done`` from the same bytes, so the runner's
acceptance test and the collected facts are decided by one framing implementation.

A line belongs to this launch only when it is a threadtime log line for this tag, carries
the logcat delimiter exactly once, and the text after it matches one known message
completely:

    <MM-DD HH:MM:SS.mmm  PID  TID> <level> API26ACT_ACTIVITY: launch=<id> <message>

    launch=<id> API26ACT_ACTIVITY onCreate pid=<n> uid=<n> sdk=<n> fingerprint=<s>
    launch=<id> API26ACT_ACTIVITY onStart pid=<n> uid=<n>
    launch=<id> API26ACT_ACTIVITY DONE ok=<true|false> results=<s> sha256=<hex|empty>
    launch=<id> android_sdk_int=<n>
    launch=<id> build_fingerprint=<s>
    launch=<id> files_dir=<s> mode=<s>
    launch=<id> sqlite_version=<n.n>

Anything else -- a second delimiter, text before or after the known shape, a substring of
another launch's id, an untagged DONE -- is not this launch's evidence. An ``ok=true`` DONE
must carry a 64-hex digest; an ``ok=false`` DONE carries an empty one.
"""

import re
import sys

# The complete authoritative marker input is the tag-scoped log. It is one line per
# Activity event (tens of lines), so 64 KiB is generous; the bound exists so a runaway or
# padded log is refused instead of being scanned as a prefix. run.sh and report.py read
# the same number from this module.
MAX_BYTES = 64 * 1024
# The exact, complete results file and the runner's own status line are bounded by the
# same numbers everywhere: run.sh stops its read, the collector refuses a larger file and
# the gate refuses a larger blob. One constant per artifact, not a separate guess per
# stage, so no truncated prefix can ever be accepted as complete evidence.
RESULTS_MAX = 64 * 1024
STATUS_MAX = 4096

# The runner status is one key=value line per field. ``run.sh`` writes it only after an
# accepted read, ``report.py`` copies the exact bytes into the replay document and the gate
# parses those exact bytes; all three use this tuple and this one parser.
STATUS_FIELDS = ("status", "launch", "polled_seconds", "markers_bytes", "markers_sha256",
                 "results_bytes", "results_sha256", "done_sha256", "exit")
STATUS_DECIMAL = re.compile(r"0|[1-9][0-9]*")
STATUS_HEX64 = re.compile(r"[0-9a-f]{64}")

TAG = "API26ACT_ACTIVITY"
DELIM = TAG + ": "
ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
# The one accepted line shape: a threadtime log line for this exact tag. Requiring the
# timestamp/pid/tid/level prefix and the single delimiter means a message that merely
# contains the tag text, or a line with text around the known message, is not evidence.
LINE = re.compile(
    r"^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\s+\d+\s+\d+ [VDIWEF] "
    + re.escape(TAG) + r": (.*)$")

SHAPES = {
    "on_create": re.compile(
        r"API26ACT_ACTIVITY onCreate pid=(\d+) uid=(\d+) sdk=(\d+) fingerprint=(\S+)$"),
    "on_start": re.compile(r"API26ACT_ACTIVITY onStart pid=(\d+) uid=(\d+)$"),
    "done": re.compile(
        r"API26ACT_ACTIVITY DONE ok=(true|false) results=(\S+) sha256=([0-9a-f]{0,64})$"),
    "sdk_int": re.compile(r"android_sdk_int=(\d+)$"),
    "fingerprint": re.compile(r"build_fingerprint=(\S+)$"),
    "files_dir": re.compile(r"files_dir=(\S+) mode=(\S+)$"),
    "sqlite": re.compile(r"sqlite_version=([0-9][0-9.]*)$"),
}


def messages(raw, launch_id):
    """Yields the message text of every line that is exactly this launch's."""
    if not isinstance(launch_id, str) or not ID_RE.fullmatch(launch_id):
        return
    token = "launch=" + launch_id + " "
    for line in raw.decode("utf-8", "replace").splitlines():
        if line.count(DELIM) != 1:
            continue
        match = LINE.match(line)
        if not match:
            continue
        message = match.group(1).rstrip("\r")
        if not message.startswith(token):
            continue
        yield message[len(token):]


def parse(raw, launch_id):
    """Returns the marker facts of this launch, with no fallback.

    ``done`` holds every DONE row that carries this launch's id (valid shape only), so a
    caller can refuse zero or two rows instead of silently taking the last one.
    """
    rows = {"done": [], "on_create": 0, "on_start": 0,
            "sdk_int": [], "fingerprint": [], "files_dir": [], "sqlite": []}
    for message in messages(raw, launch_id):
        for name, pattern in SHAPES.items():
            match = pattern.fullmatch(message)
            if not match:
                continue
            if name == "done":
                rows["done"].append({"ok": match.group(1) == "true",
                                     "results": match.group(2),
                                     "sha256": match.group(3)})
            elif name in ("on_create", "on_start"):
                rows[name] += 1
            else:
                rows[name].append(match.group(1))
            break
    markers = {
        "on_create": rows["on_create"] == 1,
        "on_start": rows["on_start"] == 1,
        # ``last`` keeps the previous collector's meaning: the last scoped value wins.
        "sdk_int": rows["sdk_int"][-1] if rows["sdk_int"] else "",
        "fingerprint": rows["fingerprint"][-1] if rows["fingerprint"] else "",
        "files_dir": rows["files_dir"][-1] if rows["files_dir"] else "",
        "sqlite": rows["sqlite"][-1] if rows["sqlite"] else "",
    }
    done = None
    if len(rows["done"]) == 1:
        done = rows["done"][0]
    return {"markers": markers, "done": done, "done_rows": len(rows["done"])}


def refusal(parsed):
    """Why these bytes are not an accepted completion, or ``None``."""
    reasons = []
    if parsed["done_rows"] != 1:
        reasons.append(f"expected exactly one DONE for this launch, found {parsed['done_rows']}")
    done = parsed["done"]
    if done is not None:
        if not done["ok"]:
            reasons.append("DONE for this launch did not report ok=true")
        if not re.fullmatch(r"[0-9a-f]{64}", done["sha256"] or ""):
            reasons.append("DONE for this launch carries no results sha256")
    markers = parsed["markers"]
    for flag in ("on_create", "on_start"):
        if not markers[flag]:
            reasons.append(f"{flag} is missing for this launch")
    for key in ("sdk_int", "fingerprint", "files_dir", "sqlite"):
        if not markers[key]:
            reasons.append(f"{key} is missing for this launch")
    return reasons or None


def parse_status(raw):
    """The runner's own launch status, strictly, or ``(None, reason)``.

    The bytes are exactly what ``run.sh`` writes: one ``key=value`` line per field in
    ``STATUS_FIELDS`` order, each line terminated by a single LF, and the whole file
    terminated by its last LF. There is no empty line and no other line separator (no CR,
    no vertical tab/form feed, no Unicode line separators). ``status=complete`` and
    ``exit=0`` are required. A run that timed out, a read that failed or a marker that was
    rejected writes no status at all, and a status that does not say ``complete`` is not a
    completion. ``report.py`` and the gate both call this on the same exact bytes, so the
    collector's copy and the replayed document cannot be judged by two different grammars.
    """
    if not isinstance(raw, (bytes, bytearray)):
        return None, "runtime/runner-status.txt is not a byte string"
    if not raw:
        return None, "runtime/runner-status.txt is missing; the launch has no runner status"
    if not raw.endswith(b"\n"):
        return None, "runtime/runner-status.txt does not end with a trailing LF"
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None, "runtime/runner-status.txt is not UTF-8"
    body = text[:-1]
    # splitlines() would also accept CR, VT, FF and the Unicode separators, and would drop
    # a trailing LF or skip an embedded empty line. The runner writes LF only, so anything
    # else is a different format and is refused rather than silently normalised.
    for separator in ("\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"):
        if separator in body:
            return None, "runtime/runner-status.txt uses a separator other than LF"
    values = {}
    names = []
    for line in body.split("\n"):
        if not line:
            return None, "runtime/runner-status.txt has an empty line"
        name, separator, value = line.partition("=")
        if not separator or name not in STATUS_FIELDS:
            return None, "runtime/runner-status.txt has an unknown line"
        if name in values:
            return None, f"runtime/runner-status.txt repeats {name}"
        values[name] = value
        names.append(name)
    if tuple(names) != STATUS_FIELDS:
        return None, "runtime/runner-status.txt is not in the runner's field order"
    missing = [name for name in STATUS_FIELDS if name not in values]
    if missing:
        return None, f"runtime/runner-status.txt is missing {', '.join(missing)}"
    if values["status"] != "complete":
        return None, (f"runtime/runner-status.txt status is {values['status']!r}, "
                      "not 'complete'")
    for name in ("polled_seconds", "markers_bytes", "results_bytes", "exit"):
        if not STATUS_DECIMAL.fullmatch(values[name]):
            return None, f"runtime/runner-status.txt has a non-integer {name}"
    if values["exit"] != "0":
        return None, "runtime/runner-status.txt does not attest exit=0"
    for name in ("markers_sha256", "results_sha256", "done_sha256"):
        if not STATUS_HEX64.fullmatch(values[name]):
            return None, f"runtime/runner-status.txt has no sha256 {name}"
    if not ID_RE.fullmatch(values["launch"]):
        return None, "runtime/runner-status.txt has an invalid launch id"
    return values, None


def main(argv):
    if argv[1:] == ["--cap"]:
        print(MAX_BYTES)
        return 0
    if argv[1:] == ["--results-cap"]:
        print(RESULTS_MAX)
        return 0
    if argv[1:] == ["--status-cap"]:
        print(STATUS_MAX)
        return 0
    if len(argv) != 4 or argv[1] != "--accept":
        print("usage: markers.py --accept <log> <launch-id>\n"
              "       markers.py --cap | --results-cap | --status-cap", file=sys.stderr)
        return 2
    path, launch_id = argv[2], argv[3]
    if not ID_RE.fullmatch(launch_id):
        print("accept: refusing an invalid launch id", file=sys.stderr)
        return 2
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
    except OSError as exc:
        print(f"accept: cannot read {path}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 3
    if len(raw) > MAX_BYTES:
        # A prefix scan could find one DONE and miss a second; refuse the whole input.
        print(f"accept: the marker log is at least {len(raw)} bytes, over the "
              f"{MAX_BYTES}-byte bound; refusing to scan a prefix", file=sys.stderr)
        return 3
    parsed = parse(raw, launch_id)
    reasons = refusal(parsed)
    if reasons:
        for reason in reasons:
            print(f"accept: {reason}", file=sys.stderr)
        return 3
    print(f"done_count={parsed['done_rows']}")
    print(f"done_sha256={parsed['done']['sha256']}")
    print(f"done_results={parsed['done']['results']}")
    print(f"on_create=1")
    print(f"on_start=1")
    print(f"sdk={parsed['markers']['sdk_int']}")
    print(f"sqlite={parsed['markers']['sqlite']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
