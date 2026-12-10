"""Two Swift writers under an independently observed SQLite write lock.

The parent creates a disposable WAL database with the pinned Rust reader/writer
CLI, then holds the write lock in a helper process (this same file run with
``--holder``). Two separate OS processes, each running the shared
``NativeStore.rename`` mutator compiled unchanged, emit a ``started`` event
before the parent sends the release. Each writer is handed only the throwaway
directory and picks the historical ``lists.sqlite`` there through the shared
``StoreLocation`` rule; its ``started`` frame names that file, and the parent
asserts both chose the same path. A ``--check-paths`` run asserts the rule's
three branches (DEBUG override, App Group, Application Support fallback) by
controlled input and that the later lookups are not asked when an earlier one
answers. The parent stamps the release send itself, after both events arrived,
and a zero-timeout ``BEGIN IMMEDIATE`` probe confirms the lock is still held at
that point. Both writers must then return success only after the holder began
releasing, and both changes are verified.

Deliberate limits of the claim: ``started`` is emitted before the mutator opens
SQLite, so this probe does not show that either process had reached the SQLite
busy wait when the lock was observed. What it shows is launch ordering under an
independently observed lock plus commit ordering across the release. The holder
stamps ``releasing`` before ``COMMIT``, so that stamp is a conservative lower
bound on the unlock, never an overstatement of it.

Afterwards independent Rust and SQLite readers verify both rows, the per-field
registers, WAL mode and integrity. A separate bounded control runs one more
writer while the lock is held and measures the mutator's own 5000 ms busy
timeout; that writer must fail without changing the store. A successful rename
afterwards proves the store is not poisoned. No real App Group, Keychain or
production-code behaviour is claimed: the App Group branch is exercised with a
controlled path, not an entitled container.

Usage:
    check-swift-contention.py <rust lists CLI> <swift writer helper>
"""

import json
import os
import re
import select
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

FRAME_TIMEOUT = 10.0
WRITER_TIMEOUT = 20.0
CLI_TIMEOUT = 20.0
BUSY_TIMEOUT = 15.0
MAX_FRAME = 512


def read_frame(process: subprocess.Popen, deadline: float, limit: int = MAX_FRAME) -> str:
    """Read one newline-terminated ASCII frame, bounded and without over-read.

    ``select`` alone is not enough: a child may deliver half a line and keep the
    write end open. Reading exactly one byte at a time from the raw descriptor
    never consumes past the newline, and every byte is bounded by the absolute
    deadline and by ``limit``.
    """
    stdout = process.stdout
    assert stdout is not None
    descriptor = stdout.fileno()
    frame = bytearray()
    raw_args = process.args
    name = raw_args[0] if isinstance(raw_args, (list, tuple)) else raw_args
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"no complete frame from {name} before the deadline; held {bytes(frame)!r}"
            )
        ready, _, _ = select.select([descriptor], [], [], remaining)
        if not ready:
            raise TimeoutError(
                f"no complete frame from {name} before the deadline; held {bytes(frame)!r}"
            )
        byte = os.read(descriptor, 1)
        if not byte:
            raise RuntimeError(f"output from {name} ended inside a frame: {bytes(frame)!r}")
        if byte == b"\n":
            return frame.decode("utf-8")
        frame += byte
        if len(frame) > limit:
            raise RuntimeError(f"frame from {name} exceeded {limit} bytes: {bytes(frame)!r}")


def terminate(*processes) -> None:
    for process in processes:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()


def self_check() -> None:
    """Exercise the bounded reader against a split frame and a stalled one."""
    split = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys,time\n"
            "sys.stdout.buffer.write(b'par');sys.stdout.buffer.flush()\n"
            "time.sleep(0.15)\n"
            "sys.stdout.buffer.write(b'tial\\n');sys.stdout.buffer.flush()\n",
        ],
        stdout=subprocess.PIPE,
    )
    try:
        assert read_frame(split, time.monotonic() + 2.0) == "partial", "split frame was not reassembled"
        assert split.wait(timeout=2.0) == 0, "split-frame child did not exit cleanly"
    finally:
        terminate(split)

    stalled = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys,time\n"
            "sys.stdout.buffer.write(b'never');sys.stdout.buffer.flush()\n"
            "time.sleep(30)\n",
        ],
        stdout=subprocess.PIPE,
    )
    try:
        started = time.monotonic()
        try:
            read_frame(stalled, started + 0.3)
        except TimeoutError:
            waited = time.monotonic() - started
            assert waited < 2.0, f"stalled frame timed out only after {waited:.2f} s"
        else:
            raise AssertionError("an incomplete frame was accepted as complete")
    finally:
        terminate(stalled)
    print("self-check: half-delivered frame reassembled; stalled frame timed out within 0.3 s")


def hold_write_lock(file: Path) -> None:
    """Helper mode: take the write lock, report it, commit on the parent's word.

    ``releasing`` is stamped before ``COMMIT``, so the reported instant is at or
    before the real unlock and cannot overstate how long the lock was held.
    """
    db = sqlite3.connect(str(file), isolation_level=None)
    db.execute("BEGIN IMMEDIATE")
    print(f"held {time.monotonic_ns()}", flush=True)
    command = sys.stdin.readline().strip()
    releasing_at = time.monotonic_ns()
    print(f"releasing {releasing_at}", flush=True)
    if command == "abort":
        db.execute("ROLLBACK")
    else:
        db.execute("COMMIT")
    db.close()


def assert_write_locked(file: Path) -> None:
    """Prove the holder owns the write lock while both Swift writers are in flight."""
    with closing(sqlite3.connect(str(file), timeout=0)) as probe:
        probe.execute("PRAGMA busy_timeout = 0")
        try:
            probe.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            assert "locked" in str(error), str(error)
        else:
            probe.execute("ROLLBACK")
            raise AssertionError("the parent's write lock was not actually held")


def snapshot(file: Path):
    """All authoritative registers and the derived task projection."""
    with closing(sqlite3.connect(str(file))) as db:
        fields = {
            tuple(row[:3]): tuple(row[3:])
            for row in db.execute("SELECT kind,id,field,value,stamp,dirty FROM fields")
        }
        tasks = {row[0]: tuple(row[1:]) for row in db.execute("SELECT * FROM tasks")}
    return fields, tasks


def titles(file: Path):
    with closing(sqlite3.connect(str(file))) as db:
        return {row[0]: row[1] for row in db.execute("SELECT id,title FROM tasks")}


def start_writer(writer: Path, directory: Path, task: str, title: str, tracked: list):
    process = subprocess.Popen(
        [str(writer), str(directory), task, title],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    tracked.append(process)
    frame = read_frame(process, time.monotonic() + FRAME_TIMEOUT)
    prefix = "started "
    assert frame.startswith(prefix), f"writer said {frame!r}, expected {prefix!r}"
    started, _, database = frame[len(prefix):].partition(" ")
    assert database, f"writer did not name its database: {frame!r}"
    return process, int(started), Path(database)


def check_paths(writer: Path, root: Path) -> str:
    """Assert the shared rule's three branches by controlled input."""
    completed = subprocess.run(
        [str(writer), "--check-paths", str(root)],
        capture_output=True,
        text=True,
        timeout=WRITER_TIMEOUT,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    line = completed.stdout.strip()
    match = re.fullmatch(r"paths debug=(.*) group=(.*) support=(.*)", line)
    assert match, line
    debug, group, support = (Path(part) for part in match.groups())
    assert debug.resolve() == root.resolve(), f"debug branch chose {debug}, not {root}"
    assert group.resolve() == (root / "group" / "Lists").resolve(), (
        f"group branch chose {group}, not {root / 'group' / 'Lists'}"
    )
    assert support.resolve() == (root / "support" / "Lists").resolve(), (
        f"support branch chose {support}, not {root / 'support' / 'Lists'}"
    )
    return line


def finish_writer(process: subprocess.Popen, deadline: float):
    """Collect the writer's remaining events and exit status."""
    try:
        out, err = process.communicate(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        process.kill()
        process.communicate()
        raise TimeoutError(f"writer {process.pid} did not finish before the deadline")
    return out.decode("utf-8", "replace"), err.decode("utf-8", "replace"), process.returncode


def assert_register(fields, task: str, title: str, previous_stamp: str):
    value, stamp, dirty = fields[("task", task, "title")]
    assert json.loads(value) == title, f"register holds {value!r}, expected {title!r}"
    assert stamp > previous_stamp, f"stamp {stamp} did not advance past {previous_stamp}"
    assert dirty == 1, f"register is not dirty: {dirty!r}"
    return stamp


def main() -> None:
    rust = Path(sys.argv[1]).resolve(strict=True)
    writer = Path(sys.argv[2]).resolve(strict=True)
    self_check()

    with tempfile.TemporaryDirectory(prefix="lists-contention-") as tmp:
        root = Path(tmp)
        file = root / "lists.sqlite"
        print("evidence:", check_paths(writer, root))

        def lists(*args: str) -> str:
            completed = subprocess.run(
                [str(rust), str(root), *args],
                capture_output=True,
                text=True,
                timeout=CLI_TIMEOUT,
                check=True,
            )
            return completed.stdout.rstrip("\n")

        keep = lists("add", "Keep this task")
        first = lists("add", "Writer A original")
        second = lists("add", "Writer B original")
        assert lists("list").splitlines() == [
            "inbox\t\tKeep this task",
            "inbox\t\tWriter A original",
            "inbox\t\tWriter B original",
        ]
        baseline_fields, baseline_tasks = snapshot(file)

        # Keep one read connection open across the write phase so that the WAL is
        # not folded away when the short-lived writers close.
        guard = sqlite3.connect(str(file), isolation_level=None)
        try:
            journal_mode = guard.execute("PRAGMA journal_mode").fetchone()[0]
            assert journal_mode == "wal", f"Rust store is not in WAL mode: {journal_mode}"
            version_before = guard.execute("PRAGMA data_version").fetchone()[0]

            holder = None
            writers = []
            try:
                holder = subprocess.Popen(
                    [sys.executable, str(Path(__file__).resolve()), "--holder", str(file)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                )
                held = read_frame(holder, time.monotonic() + FRAME_TIMEOUT)
                assert held.startswith("held "), f"holder said {held!r}"
                held_at = int(held[len("held "):])

                a, a_started, a_database = start_writer(writer, root, first, "Writer A contended", writers)
                b, b_started, b_database = start_writer(writer, root, second, "Writer B contended", writers)
                assert a.pid != b.pid, "the two Swift writers share one process"
                assert a_database.resolve() == file.resolve(), (
                    f"writer A selected {a_database}, not the historical {file}"
                )
                assert b_database.resolve() == file.resolve(), (
                    f"writer B selected {b_database}, not the historical {file}"
                )

                # The lock is still held: neither writer can have written, and
                # nothing has committed since the holder took the lock.
                assert titles(file) == {
                    keep: "Keep this task",
                    first: "Writer A original",
                    second: "Writer B original",
                }, "a title changed while the parent held the write lock"
                assert_write_locked(file)
                version_during = guard.execute("PRAGMA data_version").fetchone()[0]
                assert version_during == version_before, "a write committed while the lock was held"

                # The parent's own stamp for the release send follows both
                # ``started`` events, so launch order is causal, not clock skew.
                release_sent = time.monotonic_ns()
                assert holder.stdin is not None
                holder.stdin.write(b"release\n")
                holder.stdin.flush()
                released = read_frame(holder, time.monotonic() + FRAME_TIMEOUT)
                assert released.startswith("releasing "), f"holder said {released!r}"
                releasing_at = int(released[len("releasing "):])
                assert a_started < release_sent and b_started < release_sent, (
                    "a writer reported starting only after the parent sent the release"
                )
                assert release_sent <= releasing_at, (
                    f"release stamp {release_sent} follows the holder's {releasing_at}"
                )

                results = {}
                for name, process, started in (("a", a, a_started), ("b", b, b_started)):
                    out, err, code = finish_writer(process, time.monotonic() + WRITER_TIMEOUT)
                    assert code == 0, f"writer {name} exited {code}: {err}"
                    assert err == "", f"writer {name} wrote to stderr: {err}"
                    events = out.splitlines()
                    assert len(events) == 1 and events[0].startswith("done "), events
                    done, status = events[0][len("done "):].split()
                    assert status == "0", f"writer {name} reported status {status}"
                    results[name] = int(done)
                    assert int(done) > releasing_at, (
                        f"writer {name} finished before the holder began releasing"
                    )
                assert holder.wait(timeout=FRAME_TIMEOUT) == 0
                print(
                    "evidence: lock observed held %.3f ms; writer A pid %d started %.3f ms "
                    "before release send, finished %.3f ms after release began; writer B pid %d "
                    "started %.3f ms before release send, finished %.3f ms after release began"
                    % (
                        (releasing_at - held_at) / 1e6,
                        a.pid,
                        (release_sent - a_started) / 1e6,
                        (results["a"] - releasing_at) / 1e6,
                        b.pid,
                        (release_sent - b_started) / 1e6,
                        (results["b"] - releasing_at) / 1e6,
                    )
                )
            finally:
                terminate(holder, *writers)

            after_fields, after_tasks = snapshot(file)
            stamp_a = assert_register(
                after_fields, first, "Writer A contended", baseline_fields[("task", first, "title")][1]
            )
            stamp_b = assert_register(
                after_fields, second, "Writer B contended", baseline_fields[("task", second, "title")][1]
            )
            assert stamp_a != stamp_b, "both writers stored the same stamp"

            # Only the two requested titles may differ, in registers and projection.
            wanted_fields = dict(baseline_fields)
            for task, title in ((first, "Writer A contended"), (second, "Writer B contended")):
                value, stamp, dirty = wanted_fields[("task", task, "title")]
                wanted_fields[("task", task, "title")] = (json.dumps(title, ensure_ascii=False), stamp, dirty)
            assert set(after_fields) == set(wanted_fields), "the set of registers changed"
            for key, (value, stamp, dirty) in after_fields.items():
                if key in (("task", first, "title"), ("task", second, "title")):
                    continue
                assert (value, stamp, dirty) == wanted_fields[key], f"unrelated register {key} changed"

            wanted_tasks = dict(baseline_tasks)
            for task, title in ((first, "Writer A contended"), (second, "Writer B contended")):
                row = list(wanted_tasks[task])
                row[3] = title
                wanted_tasks[task] = tuple(row)
            assert after_tasks == wanted_tasks, "the task projection changed beyond the two titles"

            assert guard.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "integrity_check failed"
            assert guard.execute("PRAGMA foreign_key_check").fetchall() == [], "foreign_key_check failed"
            wal = Path(str(file) + "-wal")
            assert wal.exists() and wal.stat().st_size > 0, "no live WAL after the contended writes"

            rust_rows = lists("list").splitlines()
            assert rust_rows == [
                "inbox\t\tKeep this task",
                "inbox\t\tWriter A contended",
                "inbox\t\tWriter B contended",
            ], rust_rows

            # Alternate the implementations on the same file: Rust writes a note,
            # then Swift renames again, and Rust reads the final state.
            note = "Заметка 🌿"
            lists("note", first, note)
            assert note in lists("note", first), "Rust could not read back its own note"
            assert "inbox\t\tKeep this task" in lists("list").splitlines()
            recovery = subprocess.run(
                [str(writer), str(root), first, "Writer A after Rust note"],
                capture_output=True,
                text=True,
                timeout=WRITER_TIMEOUT,
            )
            assert recovery.returncode == 0, recovery.stderr
            rows = lists("list").splitlines()
            assert "inbox\t\tWriter A after Rust note" in rows, rows
            assert note in lists("note", first), "Swift's later rename lost the Rust note"

            # Bounded failure control: the holder outlives the mutator's 5000 ms
            # busy timeout, so the third writer must fail without writing.
            before_failure = snapshot(file)
            holder = subprocess.Popen(
                [sys.executable, str(Path(__file__).resolve()), "--holder", str(file)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
            )
            try:
                held = read_frame(holder, time.monotonic() + FRAME_TIMEOUT)
                assert held.startswith("held "), f"holder said {held!r}"
                failed_at = time.monotonic()
                failed = subprocess.run(
                    [str(writer), str(root), keep, "Must not persist"],
                    capture_output=True,
                    text=True,
                    timeout=BUSY_TIMEOUT,
                )
                waited_ms = (time.monotonic() - failed_at) * 1000
                assert failed.returncode == 1, (
                    f"blocked writer exited {failed.returncode}, stderr {failed.stderr!r}"
                )
                assert "database is locked" in failed.stderr, failed.stderr
                assert "done " in failed.stdout and failed.stdout.rstrip().endswith(" 1"), failed.stdout
                # It must have spent the bounded busy retry window, not failed early.
                assert 2000 <= waited_ms < BUSY_TIMEOUT * 1000, f"busy control lasted {waited_ms:.0f} ms"
                print("evidence: busy-timeout failure control waited %.0f ms" % waited_ms)
                assert snapshot(file) == before_failure, "the failed writer changed the store"
                assert holder.stdin is not None
                holder.stdin.write(b"release\n")
                holder.stdin.flush()
                assert read_frame(holder, time.monotonic() + FRAME_TIMEOUT).startswith("releasing ")
                assert holder.wait(timeout=FRAME_TIMEOUT) == 0
            finally:
                terminate(holder)

            after_release = subprocess.run(
                [str(writer), str(root), keep, "Recovered after busy"],
                capture_output=True,
                text=True,
                timeout=WRITER_TIMEOUT,
            )
            assert after_release.returncode == 0, after_release.stderr
            assert "inbox\t\tRecovered after busy" in lists("list").splitlines()
            assert guard.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert guard.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        finally:
            guard.close()

    print(
        "PASS: two distinct Swift processes had already started the unchanged rename mutator "
        "while an independently probed write lock was held; both succeeded only after the "
        "holder began releasing and both changes read back; registers, WAL and integrity hold; "
        "a separate bounded control failed without writing"
    )


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--holder":
        hold_write_lock(Path(sys.argv[2]))
    else:
        main()
