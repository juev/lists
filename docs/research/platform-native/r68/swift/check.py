#!/usr/bin/env python3
"""Compare the research Swift window with a test binary of the pinned Rust core."""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys

TEST = "store::r68_window_oracle::emit_window"
PREFIX = "R68_WINDOW:"


def decode_window(text):
    window = json.loads(text)
    if window is None:
        return None
    if not isinstance(window, dict) or set(window) != {"utcMs", "civilMinutes"}:
        raise ValueError(f"invalid window shape: {window!r}")
    for key, valid in (("utcMs", lambda x: type(x) is int and x >= 0),
                       ("civilMinutes", lambda x: isinstance(x, str) and
                        re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}", x))):
        bounds = window[key]
        if not isinstance(bounds, list) or len(bounds) != 2 or not all(map(valid, bounds)):
            raise ValueError(f"invalid {key}: {bounds!r}")
    return window


def accepts(window, stamp, civil):
    if window is None:
        return False
    lo, hi = window["utcMs"]
    first, last = window["civilMinutes"]
    return lo <= stamp <= hi and first <= civil <= last


def differences(case, window):
    errors = []
    if window != case["expected"]:
        errors.append(f"expected {case['expected']!r}, got {window!r}")
    for stamp, civil, expected in case["checks"]:
        if accepts(window, stamp, civil) != expected:
            errors.append(f"stamp {stamp}, civil {civil}: expected {expected}")
    return errors


def self_test(cases):
    ids = [case["id"] for case in cases]
    if len(ids) != len(set(ids)):
        raise ValueError("duplicate case ID")
    for case in cases:
        expected = decode_window(json.dumps(case["expected"]))
        if differences(case, expected):
            raise ValueError(f"inconsistent controls: {case['id']}")
    default = next(case for case in cases if case["id"] == "default-5s")
    stamps = default["expected"]["utcMs"]
    minutes = default["expected"]["civilMinutes"]
    mutations = [
        None,
        {"utcMs": [stamps[0] + 1, stamps[1]], "civilMinutes": minutes},
        {"utcMs": stamps, "civilMinutes": [minutes[0], "2026-10-05T10:02"]},
    ]
    for window in mutations:
        if len(differences(default, window)) < 2:
            raise ValueError("self-test: controls missed a synthetic mutation")
    print(f"synthetic only: {len(cases)} windows, {sum(len(c['checks']) for c in cases)} controls; "
          f"{len(mutations)} mutations rejected")


def run(argv, env, data=None):
    result = subprocess.run(argv, input=data, text=True, capture_output=True, env=env, timeout=30)
    if result.returncode != 0:
        raise ValueError(f"{argv[0]} exited {result.returncode}:\n{result.stdout}{result.stderr}")
    return result.stdout


def oracle_from_messages(file):
    messages = [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]
    binaries = [m["executable"] for m in messages if m.get("reason") == "compiler-artifact"
                and m["target"]["name"] == "lists_core" and m["profile"]["test"] and m["executable"]]
    if len(binaries) != 1:
        raise ValueError(f"expected one lists_core libtest executable, got {binaries!r}")
    return binaries[0]


def compare(cases, messages, swift):
    oracle = oracle_from_messages(messages)
    failed = False
    env = dict(os.environ, TZ="Pacific/Honolulu")  # not any fixture's explicit clock
    for case in cases:
        payload = json.dumps({k: v for k, v in case.items() if k != "expected"})
        rust_env = dict(env, R68_CASE=payload, TZ=case.get("namedZone", "Pacific/Honolulu"))
        text = run([oracle, "--exact", TEST, "--nocapture"], rust_env)
        lines = [line[len(PREFIX):] for line in text.splitlines() if line.startswith(PREFIX)]
        if len(lines) != 1:
            raise ValueError(f"{case['id']}: expected one Rust result:\n{text}")
        rust = decode_window(lines[0])
        errors = differences(case, rust)
        if errors:
            raise ValueError(f"{case['id']}: pinned Rust disagrees with fixture: {'; '.join(errors)}")
        try:
            native = decode_window(run([str(swift.resolve())], env, data=payload))
        except (ValueError, subprocess.TimeoutExpired) as error:
            raise ValueError(f"{case['id']}: {error}") from error
        errors = differences(case, native)
        if native != rust or errors:
            print(f"{case['id']}: Swift/Rust mismatch: {'; '.join(errors)}", file=sys.stderr)
            failed = True
        else:
            print(f"{case['id']}: matched")
    return int(failed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--cargo-messages", type=Path)
    parser.add_argument("--swift", type=Path)
    args = parser.parse_args()
    try:
        cases = json.loads(Path(__file__).with_name("corpus.json").read_text(encoding="utf-8"))
        if args.self_test and not (args.cargo_messages or args.swift):
            self_test(cases)
            return 0
        if args.self_test or not (args.cargo_messages and args.swift):
            parser.error("use --self-test or supply both --cargo-messages and --swift")
        if platform.system() != "Darwin":
            raise ValueError("native comparison requires macOS")
        return compare(cases, args.cargo_messages, args.swift)
    except (OSError, ValueError, subprocess.TimeoutExpired, TypeError, KeyError) as error:
        print(error, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
