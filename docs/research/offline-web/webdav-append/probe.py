#!/usr/bin/env python3
"""Test-only browser <-> WsgiDAV <-> native Rust Lists append/recovery probe.

Runs on loopback with disposable copies of the checked-in fixture. The browser
writer in candidate.js is an experiment, not a product writer. The native Rust
Lists v0.8.10 binary is supplied with LISTS_NATIVE_BIN and checked against its
pinned SHA-256 and size. No remote endpoint is configurable.
"""
import hashlib
import http.cookiejar
import io
import json
import os
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
APP = REPO / "web" / "offline"
READER = APP / "webdav-read.mjs"
FIXTURE = APP / "tests" / "fixtures" / "webdav"

PIN = {
    "sourceRepository": "ghcr.io/juev/lists",
    "sourceTag": "0.8.10",
    "sourceReleaseUrl": "https://github.com/juev/lists/releases/tag/v0.8.10",
    "sourceCommit": "02c173cb7172b8305df801be4561aaf04470176b",
    "sourceManifestDigest": "sha256:ba9d0e904b54ad2fc87db0f9505fce5c518d0d6ae8636074f1490bef7bc916d7",
    "binarySha256": "b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876",
    "binarySize": 7825200,
}

if os.environ.get("WSGIDAV_PYTHON") and os.environ.get("_LISTS_DAV_REEXEC") != "1":
    target = os.environ["WSGIDAV_PYTHON"]
    resolved = target if os.sep in target else shutil.which(target)
    if not resolved or not os.access(resolved, os.X_OK):
        raise SystemExit(f"WSGIDAV_PYTHON is not executable: {target}")
    if os.path.abspath(sys.executable) != os.path.abspath(resolved):
        env = os.environ.copy()
        env["_LISTS_DAV_REEXEC"] = "1"
        os.execve(resolved, [resolved, str(Path(__file__).resolve()), *sys.argv[1:]], env)

try:
    from cheroot import wsgi
    from wsgidav.fs_dav_provider import FilesystemProvider
    from wsgidav.wsgidav_app import WsgiDAVApp
except ImportError as exc:
    raise SystemExit(
        "WsgiDAV 4.4.1 and cheroot 11.1.2 are required. Set WSGIDAV_PYTHON to a "
        "Python environment that imports wsgidav and cheroot."
    ) from exc


def require_executable(value, label, fallbacks=()):
    for item in ([value] if value else []) + list(fallbacks):
        found = item if os.sep in item else shutil.which(item)
        if found and os.path.isfile(found) and os.access(found, os.X_OK):
            return os.path.abspath(found)
    raise SystemExit(f"{label} not found. Set {label} to an executable.")


def main():
    node = require_executable(os.environ.get("NODE"), "NODE", ("node",))
    chromium = require_executable(
        os.environ.get("CHROMIUM"), "CHROMIUM",
        ("/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"),
    )
    os.environ["CHROMIUM"] = chromium
    if os.environ.get("PLAYWRIGHT_PATH"):
        os.environ["PLAYWRIGHT_PATH"] = os.path.abspath(
            os.path.expanduser(os.environ["PLAYWRIGHT_PATH"])
        )
    if not READER.is_file():
        raise SystemExit(f"Production WebDAV reader is missing: {READER}")
    if not (HERE / "candidate.js").is_file() or not (HERE / "test.cjs").is_file():
        raise SystemExit("candidate.js and test.cjs must sit beside probe.py")

    native_value = os.environ.get("LISTS_NATIVE_BIN")
    if not native_value:
        raise SystemExit(
            "LISTS_NATIVE_BIN is required: Linux amd64 Lists v0.8.10 binary with "
            f"SHA-256 {PIN['binarySha256']} and size {PIN['binarySize']}."
        )
    binary = Path(os.path.abspath(os.path.expanduser(native_value)))
    if not binary.is_file():
        raise SystemExit(f"LISTS_NATIVE_BIN is not a file: {binary}")

    manifest = json.loads((FIXTURE / "manifest.json").read_bytes())
    prov = manifest["provenance"]
    sha = lambda data: hashlib.sha256(data).hexdigest()

    def verify():
        assert manifest.get("schema") == 1
        for key, expected in PIN.items():
            assert prov.get(key) == expected, (key, prov.get(key))
        assert prov.get("vaultFormat") == 2 and prov.get("vaultId")
        assert prov.get("sourceReleaseUrl") == PIN["sourceReleaseUrl"]
        for row in manifest["files"]:
            path = FIXTURE / row["path"]
            assert not path.is_symlink() and FIXTURE in path.resolve().parents
            data = path.read_bytes()
            assert sha(data) == row["sha256"] and len(data) == row["size"], row["path"]
        assert sha(binary.read_bytes()) == PIN["binarySha256"] == prov["binarySha256"]
        assert binary.stat().st_size == PIN["binarySize"] == prov["binarySize"]

    verify()
    host = "127.0.0.1"
    pw = secrets.token_hex(18)
    events = []
    rawvault = (FIXTURE / "vault/lists/vault.json").read_bytes()
    assert json.loads(rawvault) == dict(format=2, vault=prov["vaultId"])
    oracle_bytes = (FIXTURE / "oracle-fields.json").read_bytes()
    rows = json.loads(oracle_bytes)
    assert len(rows) == 159
    assert oracle_bytes == (json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    task = next(r[1] for r in rows if r[2:4] == ["title", "Call electrician about outlets"])
    title = "Browser «521» — Ω"
    reply = "Native reply 521"

    stored = threading.Event()
    release = threading.Event()
    shell = None

    class Shell(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/":
                data = b"<!doctype html><title>isolated fixture</title>"
                mime = "text/html"
            elif self.path == "/read.mjs":
                data = READER.read_bytes()
                mime = "text/javascript"
            elif self.path == "/commit":
                if not stored.wait(6):
                    self.send_error(504)
                    return
                data = b"ok"
                mime = "text/plain"
            elif self.path == "/release":
                release.set()
                data = b"ok"
                mime = "text/plain"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format, *args):
            pass

    def recorder(environ, start_response):
        method = environ["REQUEST_METHOD"]
        path = environ["PATH_INFO"]
        origin = environ.get("HTTP_ORIGIN")
        row = [method, path, origin, environ.get("HTTP_IF_NONE_MATCH")]
        data = None
        if method == "PUT" and origin:
            assert origin == shell, origin
            assert path.startswith((
                "/round/lists/log/", "/conflict/lists/log/", "/created/lists/log/",
            )), path
            assert row[3] == "*", row[3]
            data = environ["wsgi.input"].read(int(environ["CONTENT_LENGTH"]))
            environ["wsgi.input"] = io.BytesIO(data)

        def record(status, headers, *rest):
            row.extend([
                int(status[:3]),
                sha(data) if data is not None else None,
                {k.lower(): v for k, v in headers}.get("access-control-allow-origin"),
            ])
            events.append(row)
            if method == "PUT" and origin and path.startswith("/round/") and row[4] == 201:
                assert (root / path[1:]).read_bytes() == data
                stored.set()
                assert release.wait(10)
            return start_response(status, headers, *rest)

        return dav(environ, record)

    def tree(folder):
        return {
            str(p.relative_to(folder)): sha(p.read_bytes())
            for p in folder.rglob("*") if p.is_file()
        }

    def peer(dev, stamp):
        with socket.socket() as sock:
            sock.bind((host, 0))
            port = sock.getsockname()[1]
        address = f"{host}:{port}"
        state = tmp / "native"
        state.mkdir()
        webpw = secrets.token_hex(18)
        env = dict(
            HOME=str(tmp), TMPDIR=str(tmp), LISTS_WEB_LISTEN=address,
            LISTS_WEB_DATA=str(state), LISTS_WEB_PASSWORD=webpw,
            LISTS_SYNC="webdav", LISTS_SYNC_URL=base + "round/",
            LISTS_SYNC_USER="probe", LISTS_SYNC_PASSWORD=pw,
        )
        client = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        )

        def request(path, payload=None):
            req = urllib.request.Request(
                "http://" + address + "/api/" + path,
                data=None if payload is None else json.dumps(payload).encode(),
                headers={"Content-Type": "application/json", "X-Lists": "1"},
            )
            with client.open(req, timeout=8) as response:
                return json.load(response)

        def call(op, **kwargs):
            return request("call", dict(op=op, **kwargs))

        def check(value):
            assert request("task?id=" + task)["task"]["title"] == value
            with sqlite3.connect((state / "lists.sqlite").as_uri() + "?mode=ro", uri=True) as db:
                assert dict(db.execute("select device,seq from peers"))[dev] == 1
                current = [
                    [k, i, f, json.loads(val), t]
                    for k, i, f, val, t in db.execute(
                        "select kind,id,field,value,stamp from fields order by kind,id,field"
                    )
                ]
                assert db.execute("select title from tasks where id=?", (task,)).fetchone()[0] == value
            db.close()
            previous = [r for r in rows if r[:3] != ["task", task, "title"]]
            other = [r for r in current if r[:3] != ["task", task, "title"]]
            assert json.dumps(previous, sort_keys=True) == json.dumps(other, sort_keys=True), (
                len(previous), len(other), [r[:3] for r in other if r not in previous][:5],
            )
            match = [r for r in current if r[:3] == ["task", task, "title"]]
            assert len(match) == 1 and match[0][3] == value
            assert (match[0][4] == stamp if value == title else match[0][4] > stamp and not match[0][4].endswith(dev))
            print("native HTTP + SQLite verified:", value, match[0][4], len(current), flush=True)
            return current

        assert (root / "round/lists/vault.json").read_bytes() == rawvault
        proc = subprocess.Popen(
            [str(binary)], cwd=tmp, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            for attempt in range(100):
                assert proc.poll() is None, "native exited"
                try:
                    with socket.create_connection((host, port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.03)
            else:
                raise AssertionError("native readiness")
            assert request("login", {"password": webpw}) == {"ok": True}
            print("pull:", call("sync"))
            check(title)
            call("setTitle", id=task, value=reply)
            print("push:", call("sync"))
            after = check(reply)
            print("repeat:", call("sync"))
            assert check(reply) == after
            return after
        finally:
            proc.terminate()
            proc.wait(timeout=5)

    def exercise():
        opts = dict(
            shell=shell, base=base, password=pw, username="probe",
            task=task, title=title, reply=reply,
            vault=rawvault.decode(), rows=rows,
        )

        def browser(stage):
            res = subprocess.run(
                [node, str(HERE / "test.cjs"), stage],
                input=json.dumps(opts), text=True, cwd=tmp,
                capture_output=True, timeout=45,
            )
            if res.returncode:
                print(res.stderr.replace(pw, "[redacted]")[:3800])
                raise AssertionError("Chromium " + stage)
            return json.loads(res.stdout)

        result = browser("write")
        print("browser:", result, flush=True)
        assert result["state"] == "acked", "browser append not acknowledged"
        assert stored.is_set() and release.is_set()

        puts = [e for e in events if e[0] == "PUT" and e[2]]
        assert [e[4] for e in puts if e[1].startswith(("/round/", "/conflict/"))] == [201, 412, 412], puts
        assert [e[4] for e in puts if e[1].startswith("/created/")] == [201], puts
        assert all(e[2] == shell == e[6] and e[3] == "*" for e in puts)
        assert len({e[5] for e in puts if e[1].startswith(("/round/", "/conflict/"))}) == 1
        assert all(e[0] in ["PROPFIND", "GET", "OPTIONS", "PUT"] for e in events)
        for case in ["encrypted", "future", "old", "wrong", "malformed"]:
            assert [
                e[0] for e in events
                if e[1].startswith("/" + case + "/") and e[0] != "OPTIONS"
            ] == ["GET"]

        dev = result["device"]
        stamp = result["stamp"]
        name = "lists/log/" + dev + "-0000000001.jsonl"
        wire = lambda value: (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        expected = wire(dict(v=2, device=dev, seq=1, count=1)) + wire(
            dict(k="task", i=task, f="title", v=title, t=stamp)
        )
        assert stamp > max(r[4] for r in rows) and stamp.endswith("-" + dev)
        assert tree(root / "round") == before | {name: sha(expected)}
        assert (root / "round" / name).read_bytes() == expected
        assert tree(root / "conflict") == before | {
            name: sha(expected.replace(b'"seq":1,"count":1', b'"count":1,"seq":1'))
        }

        delivered = result.get("delivered")
        assert delivered and delivered["state"] == "acked" and delivered["status"] == 201, delivered
        assert result.get("deliveredIdle") == "idle", result.get("deliveredIdle")
        ndev = delivered["device"]
        nstamp = delivered["stamp"]
        assert len(ndev) == 12 and ndev != dev and all(c in "0123456789abcdef" for c in ndev)
        assert nstamp > max(r[4] for r in rows) and nstamp.endswith("-" + ndev)
        nname = "lists/log/" + ndev + "-0000000001.jsonl"
        nexpected = wire(dict(v=2, device=ndev, seq=1, count=1)) + wire(
            dict(k="task", i=task, f="title", v=title, t=nstamp)
        )
        assert tree(root / "created") == before | {nname: sha(nexpected)}
        assert (root / "created" / nname).read_bytes() == nexpected
        put_index = next(
            index for index, e in enumerate(events)
            if e[:4] == ["PUT", "/created/" + nname, shell, "*"]
            and e[4] == 201 and e[5] == sha(nexpected) and e[6] == shell
        )
        assert any(
            g[:3] == ["GET", "/created/" + nname, shell] and g[4] == 200
            for g in events[put_index + 1:]
        )
        assert not any(
            e[0] == "PUT" and e[1].startswith("/created/") and e[4] != 201 for e in events
        )
        print(
            "verified bytes:", len(expected), sha(expected),
            "conditional PUTs:", [e[4] for e in puts], flush=True,
        )

        native_rows = peer(dev, stamp)
        actual = browser("read")
        assert json.dumps(actual, sort_keys=True) == json.dumps(native_rows, sort_keys=True), str(actual)[:120]
        assert all(
            tree(root / "round").get(path) == value
            for path, value in (before | {name: sha(expected)}).items()
        )
        reply_stamp = next(r[4] for r in native_rows if r[:3] == ["task", task, "title"])
        ndev = reply_stamp.split("-")[-1]
        nlog = "lists/log/" + ndev + "-0000000001.jsonl"
        native_wire = wire(dict(v=2, device=ndev, seq=1, count=1)) + wire(
            dict(k="task", i=task, f="title", v=reply, t=reply_stamp)
        )
        assert (root / "round" / nlog).read_bytes() == native_wire
        assert any(r[:3] == ["GET", "/round/" + nlog, shell] and r[4] == 200 for r in events)
        assert any(r[:3] == ["GET", "/round/" + name, None] and r[4] == 200 for r in events)
        assert all(
            any(
                g[:3] == ["GET", e[1], shell] and g[4] == 200
                for g in events[events.index(e) + 1:]
            )
            for e in puts if e[4] == 412
        )
        print("PASS native -> browser", len(actual), "registers; both directions")

    with tempfile.TemporaryDirectory(prefix="ldav-") as work:
        tmp = Path(work)
        root = tmp / "dav"
        root.mkdir()
        os.environ["HOME"] = work
        for case in ("round", "conflict", "created", "encrypted", "future", "old", "wrong", "malformed"):
            for item in manifest["files"]:
                if item["path"].startswith("vault/"):
                    target = root / case / item["path"][6:]
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(FIXTURE / item["path"], target)
        before = tree(root / "round")
        for case, version in [("encrypted", 4), ("future", 5), ("old", 1), ("wrong", 2)]:
            (root / case / "lists/vault.json").write_text(
                json.dumps(dict(format=version, vault="other" if case == "wrong" else prov["vaultId"]))
            )
        (root / "malformed/lists/vault.json").write_text("{")
        site = ThreadingHTTPServer((host, 0), Shell)
        shell = "http://%s:%d" % site.server_address
        dav = WsgiDAVApp(dict(
            host=host,
            provider_mapping={"/": FilesystemProvider(str(root), readonly=False)},
            http_authenticator=dict(accept_basic=True, accept_digest=False, default_to_digest=False),
            simple_dc={"user_mapping": {"*": {"probe": {"password": pw}}}},
            cors=dict(
                allow_origin=shell,
                allow_methods=["GET", "PROPFIND", "OPTIONS", "PUT"],
                allow_headers=["Depth", "Content-Type", "Authorization", "If-None-Match"],
                expose_headers=["ETag", "DAV"],
                max_age=0,
            ),
            dir_browser={"enable": False},
            logging={"enable": False},
            verbose=0,
        ))
        server = wsgi.Server((host, 0), recorder)
        server.prepare()
        base = "http://%s:%d/" % server.socket.getsockname()
        for func in (server.serve, site.serve_forever):
            threading.Thread(target=func, daemon=True).start()
        try:
            exercise()
        finally:
            release.set()
            server.stop()
            site.shutdown()
            site.server_close()
            verify()
            print(
                "writes:",
                [(r[0], r[1], r[4]) for r in events if r[0] not in ("GET", "OPTIONS", "PROPFIND", "HEAD")],
            )


if __name__ == "__main__":
    main()
