from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request

rust, go, demo_fixture, go_cli = map(lambda arg: Path(arg).resolve(), sys.argv[1:])
headers = ('Content-Type', 'Cache-Control', 'Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy')
paths = ('/healthz', '/manifest.json', '/sw.js', '/favicon.ico', '/apple-touch-icon.png',
         '/icon.svg', '/icon-32.png', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/')
with ExitStack() as stack:
    data = Path(stack.enter_context(TemporaryDirectory())) / 'data'
    shutil.copytree(demo_fixture, data)
    with sqlite3.connect(data / 'lists.sqlite') as db:
        db.execute('''INSERT INTO fields (kind,id,field,value,stamp,dirty)
                   VALUES ('settings','app','keep_done','0','000000000001-0000-aaaaaaaaaaaa',0)
                   ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value''')
    db.close()

    def serve(binary):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            addr = f'127.0.0.1:{sock.getsockname()[1]}'
        env = {'LISTS_WEB_LISTEN': addr, 'LISTS_WEB_DATA': str(data), 'LISTS_SYNC': 'off'}
        proc = subprocess.Popen([binary], env=env, stdout=subprocess.DEVNULL)

        def stop():
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=5)
        stack.callback(stop)
        for _ in range(25):
            if subprocess.run([binary, 'healthcheck'], env=env, capture_output=True).returncode == 0:
                return addr
            time.sleep(.1)
        raise RuntimeError(f'{binary.name} did not become ready')

    def read(addr, path):
        with urllib.request.urlopen(f'http://{addr}{path}', timeout=3) as reply:
            return reply.status, [reply.headers.get_all(key) for key in headers], reply.read()

    old, new = serve(rust), serve(go)
    for path in paths:
        a, b = read(old, path), read(new, path)
        assert a[:2] == b[:2], (path, a[:2], b[:2])
        assert (a[2].replace(b'0.8.10', b'go-experiment') if path == '/' else a[2]) == b[2], path
    print(f'PASS: status, selected headers and bytes match on {len(paths)} public routes')
    expected = json.loads(read(old, '/api/tasks?scope=all')[2])
    assert expected and all(len(row) == 23 for row in expected)
    assert all(any(row[key] for row in expected) for key in ('notes', 'repeat', 'subtasks', 'attachments', 'tags'))
    actual = json.loads(subprocess.check_output([go_cli, data, 'list-json'], timeout=5))
    assert len(actual) == len(expected), (len(actual), len(expected))
    for got, want in zip(actual, expected, strict=True):
        assert json.dumps(got, sort_keys=True) == json.dumps(want, sort_keys=True), (got, want)
    print(f'PASS: Go matches all 23 Rust API fields in order on {len(expected)} tasks')
