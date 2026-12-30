#!/usr/bin/env python3
"""Repair vulnerability/yanked cargo-deny findings with a lockfile-only update."""

import json
import re
import subprocess
import sys
from pathlib import Path

WORKSPACES = (("core/Cargo.toml", "core/Cargo.lock"), ("web/Cargo.toml", "web/Cargo.lock"))
LOCKFILES = {lock for _, lock in WORKSPACES}
CHECKS = ("advisories", "bans", "licenses", "sources")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z.+-]*$")


class RepairError(Exception):
    pass


def raw_output(proc):
    return f"exit {proc.returncode}, stdout={proc.stdout[:2000]!r}, stderr={proc.stderr[:2000]!r}"


def checked(cmd, root, what):
    try:
        return subprocess.run(cmd, cwd=root, capture_output=True, check=True)
    except subprocess.CalledProcessError as exc:
        raise RepairError(f"{what} failed: {raw_output(exc)}") from exc
    except OSError as exc:
        raise RepairError(f"{what}: cannot run {cmd[0]}: {exc}") from exc


def git_changes(root):
    cmd = ["git", "status", "--porcelain=v1", "--untracked-files=all", "--no-renames", "-z"]
    output = checked(cmd, root, "git status").stdout
    entries = output.decode("utf-8", "replace").split("\0")
    return [(entry[:2], entry[3:]) for entry in entries if entry]


def bad(manifest, proc, reason):
    return RepairError(f"{manifest}: {reason}; {raw_output(proc)}")


def parse_audit(manifest, proc):
    try:
        records = [json.loads(line) for line in proc.stderr.decode("utf-8").splitlines() if line.strip()]
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise bad(manifest, proc, f"non-JSON cargo-deny output: {exc}") from exc
    if (not records or any(not isinstance(r, dict) for r in records)
            or records[-1].get("type") != "summary"
            or any(r.get("type") not in ("summary", "diagnostic") for r in records)
            or sum(r.get("type") == "summary" for r in records) != 1):
        raise bad(manifest, proc, "incomplete cargo-deny output")
    try:
        fields = records[-1]["fields"]
        counts = {name: fields[name]["errors"] for name in CHECKS}
        if any(type(value) is not int or value < 0 for value in counts.values()):
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise bad(manifest, proc, "malformed cargo-deny summary") from None
    if proc.returncode == 0:
        if records[:-1] or any(counts.values()):
            raise bad(manifest, proc, "clean audit reported errors or diagnostics")
        return []
    if proc.returncode != 1:
        raise bad(manifest, proc, "cargo-deny did not finish normally")
    if any(counts[name] for name in CHECKS[1:]):
        raise bad(manifest, proc, f"non-advisory cargo-deny errors: {counts}")
    if counts["advisories"] <= 0:
        raise bad(manifest, proc, "failed audit reports no advisory errors")
    findings = []
    try:
        for record in records[:-1]:
            fields = record["fields"]
            code = fields["code"]
            if fields["severity"] != "error" or code not in ("vulnerability", "yanked"):
                raise RepairError(f"{manifest}: unrecognized finding {code!r} ({fields['severity']!r})")
            krate = fields["graphs"][0]["Krate"]
            name, version = krate["name"], krate["version"]
            if not (isinstance(name, str) and NAME_RE.fullmatch(name)
                    and isinstance(version, str) and VERSION_RE.fullmatch(version)):
                raise bad(manifest, proc, f"invalid crate {name!r}@{version!r}")
            findings.append((name, version))
    except (KeyError, IndexError, TypeError):
        raise bad(manifest, proc, "malformed cargo-deny diagnostic") from None
    if len(findings) != counts["advisories"]:
        raise bad(manifest, proc, "summary advisory errors do not match diagnostics")
    return findings


def run_audits(root):
    findings, problems = {}, []
    for manifest, _ in WORKSPACES:
        cmd = ["cargo", "deny", "--locked", "--format", "json", "--log-level", "error",
               "--manifest-path", manifest, "--config", "deny.toml", "check"]
        try:
            proc = subprocess.run(cmd, cwd=root, capture_output=True)
            found = parse_audit(manifest, proc)
        except OSError as exc:
            problems.append(f"{manifest}: cannot run cargo deny: {exc}")
            continue
        except RepairError as exc:
            problems.append(str(exc))
            continue
        if found:
            findings[manifest] = found
    if problems:
        raise RepairError("\n".join(problems))
    return findings


def check_repair_changes(root):
    changes = git_changes(root)
    unexpected = [(status, path) for status, path in changes if status != " M" or path not in LOCKFILES]
    if unexpected:
        raise RepairError("unexpected working tree changes: " + ", ".join(f"{s} {p!r}" for s, p in unexpected))
    if not changes:
        raise RepairError("cargo update changed no lockfile")
    return changes


def main():
    root, originals = Path.cwd(), {}
    try:
        changes = git_changes(root)
        if changes:
            raise RepairError("working tree is not clean: " + ", ".join(f"{s} {p!r}" for s, p in changes))
        findings = run_audits(root)
        if not findings:
            if git_changes(root):
                raise RepairError("the locked audit unexpectedly changed the working tree")
            print("clean: both workspaces pass cargo-deny")
            return 0
        originals = {lock: (root / lock).read_bytes() for _, lock in WORKSPACES}
        for manifest, _ in WORKSPACES:
            if manifest not in findings:
                continue
            specs = sorted({f"{name}@{version}" for name, version in findings[manifest]})
            cmd = ["cargo", "update", "--manifest-path", manifest]
            for spec in specs:
                cmd += ["--package", spec]
            checked(cmd, root, f"{manifest}: cargo update")
            print(f"updated {manifest}: {', '.join(specs)}")
        check_repair_changes(root)
        remaining = run_audits(root)
        if remaining:
            listing = "; ".join(f"{m}: " + ", ".join(sorted({f"{n}@{v}" for n, v in found}))
                                for m, found in remaining.items())
            raise RepairError("second audit still reports findings: " + listing)
        final = check_repair_changes(root)
        print("repaired: verified with locked audits; changed " + ", ".join(f"{s} {p!r}" for s, p in final))
        return 0
    except RepairError as exc:
        for rel, content in originals.items():
            (root / rel).write_bytes(content)
        print(f"repair-audit failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
