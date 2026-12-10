#!/usr/bin/env python3
"""Capture one preflight command under run.sh's absolute deadline.

Only a completed capture emits a frame: ``STATUS OUT_BYTES ERR_BYTES\n``.
Refusals use the helper's exit status and stderr instead.
"""

import argparse
from contextlib import closing, contextmanager, suppress
import os
import select
import selectors
import signal
import subprocess
import sys
import time


def left(deadline):
    # /proc/uptime and CLOCK_BOOTTIME both include system suspend.
    return (deadline - time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 10_000_000) / 100


class Leader:
    """Keep the adb session leader waitable until the final signal decision."""

    def __init__(self, proc):
        self.proc = proc
        self.pid = proc.pid
        self.reaped = False

    def _wait(self, flags):
        if not self.reaped:
            try:
                return os.waitid(os.P_PID, self.pid, os.WEXITED | os.WNOHANG | flags)
            except ChildProcessError:
                self.reaped = True
        return None

    def peek(self):
        return self._wait(os.WNOWAIT)

    def exited(self):
        return self.peek() is not None or self.reaped

    def kill_group(self):
        # WNOWAIT keeps even an exited leader's PID from being recycled.
        if not self.reaped:
            try:
                os.killpg(self.pid, signal.SIGKILL)
                return True
            except ProcessLookupError:
                pass
        return False

    def reap(self, limit=1):
        end = time.monotonic() + limit
        while True:
            info = self._wait(0)
            if info is not None:
                self.reaped = True
                self.proc.returncode = (info.si_status if info.si_code == os.CLD_EXITED
                                        else -info.si_status)
                return info
            if self.reaped or time.monotonic() >= end:
                return None
            time.sleep(0.01)


class CaptureError(Exception):
    pass


@contextmanager
def capture_file(name, path):
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    except OSError as exc:
        raise CaptureError(f"{name} capture open failed: {exc.strerror}") from exc
    try:
        yield fd
    finally:
        try:
            os.close(fd)
        except OSError as exc:
            raise CaptureError(f"{name} capture close failed: {exc.strerror}") from exc


def drain(proc, args):
    counts = [0, 0]
    with (capture_file("stdout", args.out) as out, capture_file("stderr", args.err) as err,
          closing(proc.stdout), closing(proc.stderr), closing(selectors.DefaultSelector()) as sel):
        for stream, dest, name, index in ((proc.stdout, out, "stdout", 0),
                                          (proc.stderr, err, "stderr", 1)):
            sel.register(stream, selectors.EVENT_READ, (dest, name, index))
        while sel.get_map():
            for key, _ in sel.select():
                dest, name, index = key.data
                try:
                    data = memoryview(os.read(key.fd, args.cap + 1 - counts[index]))
                except OSError as exc:
                    raise CaptureError(f"{name} read failed: {exc.strerror}") from exc
                if not data:
                    sel.unregister(key.fileobj)
                    continue
                while data:
                    try:
                        size = os.write(dest, data)
                    except OSError as exc:
                        raise CaptureError(f"{name} write failed: {exc.strerror}") from exc
                    if size <= 0:
                        raise CaptureError(f"{name} write failed: short write")
                    counts[index] += size
                    data = data[size:]
                if counts[index] > args.cap:
                    raise CaptureError(f"{name} is over the {args.cap}-byte bound; "
                                       "refusing a truncated capture")
    return f" {counts[0]} {counts[1]}\n".encode("ascii")


def collect(proc, args, rd, wr):
    """Put potentially stalled file I/O in a worker the caller need not join."""
    try:
        # Shed the runner's stdout/stderr before touching any capture files.
        os.dup2(wr, 1)
        os.dup2(wr, 2)
        os.close(rd)
        try:
            reply = drain(proc, args)
        except CaptureError as exc:
            reply = str(exc).encode(errors="replace")
        except Exception as exc:
            reply = f"capture setup failed: {exc}".encode(errors="replace")
        # A single small pipe write, only after both file closes have returned.
        os.write(wr, reply[:512])
        os._exit(0)
    finally:
        os._exit(125)


def capture(args):
    if left(args.deadline) <= 0:
        return 124
    rd, wr = os.pipe()
    leader = worker = None
    try:
        proc = subprocess.Popen(args.command, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                start_new_session=True)
        leader = Leader(proc)
        worker = os.fork()
        if worker == 0:
            collect(proc, args, rd, wr)
        os.close(wr)
        wr = None
        proc.stdout.close()
        proc.stderr.close()

        reply = None
        while (remaining := left(args.deadline)) > 0:
            if reply is None:
                ready, _, _ = select.select([rd], [], [], min(0.05, remaining))
                if not ready:
                    continue
                reply = os.read(rd, 512)
                if not reply.startswith(b" "):
                    raise CaptureError(reply.decode(errors="replace") or "worker returned no result")
            info = leader.peek()
            if worker is not None:
                pid, worker_status = os.waitpid(worker, os.WNOHANG)
                if pid:
                    worker = None
                    if worker_status != 0:
                        raise CaptureError("worker did not finish successfully")
            if info is not None and worker is None:
                break
            time.sleep(min(0.01, remaining))
        else:
            return 123 if leader.exited() else 124
    finally:
        # Signal before any leader reap, even if adb exited and both pipes reached EOF.
        # A killed worker or adb may still be in kernel I/O; do not join either here.
        if leader is not None:
            leader.kill_group()
        if worker is not None:
            with suppress(ProcessLookupError):
                os.kill(worker, signal.SIGKILL)
            os.waitpid(worker, os.WNOHANG)
        if leader is not None:
            leader.reap(limit=0)
        os.close(rd)
        if wr is not None:
            os.close(wr)

    # Publish only after cleanup, using the exit status saved without reaping.
    if left(args.deadline) <= 0:
        return 123
    status = info.si_status if info.si_code == os.CLD_EXITED else 128 + info.si_status
    sys.stdout.buffer.write(str(status).encode("ascii") + reply)
    sys.stdout.buffer.flush()
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--label", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--err", required=True)
    parser.add_argument("--cap", required=True, type=int)
    parser.add_argument("--deadline", required=True, type=int)
    parser.add_argument("command", nargs="+")
    args = parser.parse_args()
    if args.cap < 0 or args.deadline <= 0:
        parser.error("expected a nonnegative cap and positive deadline")
    # Children must stay waitable (even if invoked with SIGCHLD inherited ignored).
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    try:
        return capture(args)
    except Exception as exc:
        message = " ".join(str(exc).split())
        sep = " " if " is over the " in message else " capture failed: "
        print(f"run: shell v2 preflight failed: {args.label}{sep}{message}", file=sys.stderr)
        return 125


if __name__ == "__main__":
    sys.exit(main())
