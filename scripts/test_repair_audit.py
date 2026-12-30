#!/usr/bin/env python3
"""Tests for scripts/repair-audit.py with a temporary git repo and fake cargo."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).resolve().with_name("repair-audit.py")
FAKE_CARGO = r'''import json, os, sys
from pathlib import Path
args = sys.argv[1:]
with Path(os.environ["FAKE_LOG"]).open("a") as log:
    log.write(json.dumps(args) + "\n")
scenario = json.loads(Path(os.environ["FAKE_SCENARIO"]).read_text())
state_path = Path(os.environ["FAKE_STATE"])
state = json.loads(state_path.read_text()) if state_path.exists() else {}
manifest = args[args.index("--manifest-path") + 1]
if args[0] == "deny":
    responses = scenario["deny"][manifest]
    state[manifest] = state.get(manifest, 0) + 1
    state_path.write_text(json.dumps(state))
    response = responses[min(state[manifest] - 1, len(responses) - 1)]
elif args[0] == "update":
    response = scenario.get("update", {}).get(manifest, {"rc": 0})
else:
    sys.exit(2)
sys.stderr.buffer.write(bytes.fromhex(response["err_hex"]) if "err_hex" in response else response.get("err", "").encode())
for rel, content in response.get("files", {}).items():
    Path(rel).write_text(content)
sys.exit(response.get("rc", 0))
'''


def summary(advisories=0, bans=0, licenses=0, sources=0):
    values = {"advisories": advisories, "bans": bans, "licenses": licenses, "sources": sources}
    return {"type": "summary", "fields": {name: {"errors": count} for name, count in values.items()}}


def diagnostic(code, name, version, *, graphs=None):
    graphs = graphs if graphs is not None else [{
        "Krate": {"name": name, "version": version},
        "parents": [{"Krate": {"name": "some-parent", "version": "9.9.9"}, "parents": []}],
    }]
    return {"type": "diagnostic", "fields": {"severity": "error", "code": code, "graphs": graphs}}


def audit(records, rc):
    return {"rc": rc, "err": "".join(json.dumps(record) + "\n" for record in records)}


def clean():
    return audit([summary()], 0)


def vuln(name="tiny_http", version="0.12.0"):
    return audit([diagnostic("vulnerability", name, version), summary(advisories=1)], 1)


def deny_args(workspace):
    return ["deny", "--locked", "--format", "json", "--log-level", "error",
            "--manifest-path", f"{workspace}/Cargo.toml", "--config", "deny.toml", "check"]


def update_args(workspace, *specs):
    return ["update", "--manifest-path", f"{workspace}/Cargo.toml"] + [
        arg for spec in specs for arg in ("--package", spec)
    ]


def output(proc):
    return (proc.stdout + proc.stderr).decode("utf-8", "replace")


class RepairAuditTest(unittest.TestCase):
    def make_fixture(self, deny, update=None):
        tmp = tempfile.TemporaryDirectory(prefix="repair-audit-test-")
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        root = base / "repo"
        for rel, text in {
            "core/Cargo.toml": "[workspace]\nmembers = []\n",
            "web/Cargo.toml": "[workspace]\nmembers = []\n",
            "core/Cargo.lock": "# original core lock\n",
            "web/Cargo.lock": "# original web lock\n",
            "deny.toml": "[advisories]\n",
            "other.txt": "original other\n",
        }.items():
            (root / rel).parent.mkdir(parents=True, exist_ok=True)
            (root / rel).write_text(text)
        for args in (["init", "-q"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"],
                     ["config", "commit.gpgsign", "false"], ["add", "core", "web", "deny.toml", "other.txt"],
                     ["commit", "-q", "-m", "initial"]):
            subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)
        bindir = base / "bin"
        bindir.mkdir()
        cargo = bindir / "cargo"
        cargo.write_text("#!" + sys.executable + "\n" + FAKE_CARGO)
        cargo.chmod(0o755)
        scenario = base / "scenario.json"
        scenario.write_text(json.dumps({"deny": deny, "update": update or {}}))
        env = os.environ.copy()
        env.update(PATH=str(bindir) + os.pathsep + env.get("PATH", ""), FAKE_LOG=str(base / "cargo.log"),
                   FAKE_SCENARIO=str(scenario), FAKE_STATE=str(base / "cargo-state.json"))
        return SimpleNamespace(root=root, base=base, env=env, log=base / "cargo.log")

    def run_script(self, fx, env=None):
        full = fx.env | (env or {})
        return subprocess.run([sys.executable, "-B", str(SCRIPT)], cwd=fx.root, env=full, capture_output=True)

    def calls(self, fx):
        return [json.loads(line) for line in fx.log.read_text().splitlines()] if fx.log.exists() else []

    def status(self, fx):
        return subprocess.run(["git", "-C", str(fx.root), "status", "--porcelain=v1", "--untracked-files=all"],
                              check=True, capture_output=True, text=True).stdout

    def vuln_fixture(self, update, second=None):
        return self.make_fixture(
            {"core/Cargo.toml": [vuln(), second or clean()], "web/Cargo.toml": [clean()]},
            {"core/Cargo.toml": update},
        )

    def test_clean_and_dirty_working_tree(self):
        fx = self.make_fixture({"core/Cargo.toml": [clean()], "web/Cargo.toml": [clean()]})
        proc = self.run_script(fx)
        self.assertEqual(proc.returncode, 0, output(proc))
        self.assertIn("clean", output(proc))
        self.assertEqual(self.calls(fx), [deny_args("core"), deny_args("web")])
        self.assertEqual(self.status(fx), "")
        (fx.root / "other.txt").write_text("dirty\n")
        dirty = self.run_script(fx)
        self.assertNotEqual(dirty.returncode, 0)
        self.assertIn("not clean", output(dirty))
        self.assertEqual(len(self.calls(fx)), 2)

    def test_duplicate_advisories_and_multiple_crates_are_batched(self):
        fx = self.make_fixture(
            {
                "core/Cargo.toml": [
                    audit([diagnostic("vulnerability", "tiny_http", "0.12.0"),
                           diagnostic("vulnerability", "tiny_http", "0.12.0"),
                           diagnostic("vulnerability", "alpha", "1.0.0"), summary(advisories=3)], 1),
                    clean(),
                ],
                "web/Cargo.toml": [clean()],
            },
            {"core/Cargo.toml": {"rc": 0, "files": {"core/Cargo.lock": "# repaired core lock\n"}}},
        )
        proc = self.run_script(fx)
        self.assertEqual(proc.returncode, 0, output(proc))
        self.assertEqual(self.calls(fx), [deny_args("core"), deny_args("web"),
                                         update_args("core", "alpha@1.0.0", "tiny_http@0.12.0"),
                                         deny_args("core"), deny_args("web")])
        self.assertEqual(self.status(fx), " M core/Cargo.lock\n")
        self.assertEqual((fx.root / "core/Cargo.lock").read_text(), "# repaired core lock\n")

    def test_locked_audit_may_not_leave_changes(self):
        fx = self.make_fixture(
            {
                "core/Cargo.toml": [clean() | {"files": {"core/Cargo.lock": "# unexpectedly changed\n"}}],
                "web/Cargo.toml": [clean()],
            }
        )
        proc = self.run_script(fx)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("locked audit unexpectedly changed", output(proc))
        self.assertEqual(self.calls(fx), [deny_args("core"), deny_args("web")])

    def test_yanked_finding_is_remediated(self):
        fx = self.make_fixture(
            {"core/Cargo.toml": [audit([diagnostic("yanked", "crate-two", "0.1.0"), summary(advisories=1)], 1), clean()],
             "web/Cargo.toml": [clean()]},
            {"core/Cargo.toml": {"rc": 0, "files": {"core/Cargo.lock": "# repaired yanked lock\n"}}},
        )
        proc = self.run_script(fx)
        self.assertEqual(proc.returncode, 0, output(proc))
        self.assertIn(update_args("core", "crate-two@0.1.0"), self.calls(fx))
        self.assertEqual(self.status(fx), " M core/Cargo.lock\n")

    def test_unrecognized_and_non_advisory_findings_fail(self):
        for name, response, message in [
            ("code", audit([diagnostic("unmaintained", "old", "0.1.0"), summary(advisories=1)], 1), "unrecognized finding"),
            ("bans", audit([summary(bans=1)], 1), "non-advisory"),
            ("mismatch", audit([summary(advisories=1)], 1), "do not match"),
        ]:
            with self.subTest(case=name):
                fx = self.make_fixture({"core/Cargo.toml": [response], "web/Cargo.toml": [clean()]})
                proc = self.run_script(fx)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(message, output(proc))
                self.assertEqual(self.calls(fx), [deny_args("core"), deny_args("web")])
                self.assertEqual(self.status(fx), "")

    def test_tool_failure_and_malformed_output_fail_safely(self):
        for name, response, message in [
            ("non-json", {"rc": 1, "err_hex": b"\x1b[31mboom\x1b[0m\n".hex()}, "non-JSON"),
            ("missing-graph", audit([diagnostic("vulnerability", "tiny_http", "0.12.0", graphs=[]),
                                     summary(advisories=1)], 1), "malformed cargo-deny diagnostic"),
            ("interrupted", vuln() | {"rc": 2}, "did not finish normally"),
        ]:
            with self.subTest(case=name):
                fx = self.make_fixture({"core/Cargo.toml": [response], "web/Cargo.toml": [clean()]})
                proc = self.run_script(fx)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(message, output(proc))
                self.assertNotIn("\x1b", output(proc))
                self.assertEqual(self.status(fx), "")
        fx = self.make_fixture({"core/Cargo.toml": [clean()], "web/Cargo.toml": [clean()]})
        mini = fx.base / "minibin"
        mini.mkdir()
        (mini / "git").symlink_to(shutil.which("git"))
        proc = self.run_script(fx, env={"PATH": str(mini)})
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("cannot run cargo deny", output(proc))

    def test_update_failure_and_unchanged_result_fail(self):
        for name, update, message in [
            ("error", {"rc": 101, "err": "error: failed to fetch\n", "files": {"core/Cargo.lock": "# partial\n"}}, "cargo update failed"),
            ("unchanged", {"rc": 0}, "changed no lockfile"),
        ]:
            with self.subTest(case=name):
                fx = self.vuln_fixture(update)
                proc = self.run_script(fx)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(message, output(proc))
                self.assertEqual((fx.root / "core/Cargo.lock").read_text(), "# original core lock\n")
                self.assertEqual(self.status(fx), "")
                self.assertEqual(len(self.calls(fx)), 3)

    def test_second_audit_failure_rolls_back(self):
        fx = self.vuln_fixture({"rc": 0, "files": {"core/Cargo.lock": "# still vulnerable\n"}}, second=vuln())
        proc = self.run_script(fx)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("second audit", output(proc))
        self.assertEqual((fx.root / "core/Cargo.lock").read_text(), "# original core lock\n")
        self.assertEqual(self.status(fx), "")
        self.assertEqual(len(self.calls(fx)), 5)

    def test_unexpected_path_fails_and_restores_lockfile(self):
        for name, extra in [("tracked", "other.txt"), ("untracked", "stray.txt")]:
            with self.subTest(kind=name):
                fx = self.vuln_fixture({"rc": 0, "files": {"core/Cargo.lock": "# repaired\n", extra: "unexpected\n"}})
                proc = self.run_script(fx)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("unexpected working tree changes", output(proc))
                self.assertIn(extra, output(proc))
                self.assertEqual((fx.root / "core/Cargo.lock").read_text(), "# original core lock\n")


if __name__ == "__main__":
    unittest.main()
