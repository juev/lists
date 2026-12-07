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
        env = {'TZ': 'UTC', 'LISTS_WEB_LISTEN': addr, 'LISTS_WEB_DATA': str(data), 'LISTS_SYNC': 'off'}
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

    def compare(scope, *args):
        expected = json.loads(read(old, f'/api/tasks?scope={scope}')[2])
        assert expected and all(len(row) == 23 for row in expected)
        actual = json.loads(subprocess.check_output([go_cli, data, 'list-json', *args],
                                                    env={'TZ': 'UTC'}, timeout=5))
        assert len(actual) == len(expected), (scope, len(actual), len(expected))
        for got, want in zip(actual, expected, strict=True):
            assert json.dumps(got, sort_keys=True) == json.dumps(want, sort_keys=True), (scope, got, want)
        print(f'PASS: Go matches all 23 Rust API fields in order on {len(expected)} {scope} tasks')
        return expected

    rows = compare('all')
    assert all(any(row[key] for row in rows) for key in ('notes', 'repeat', 'subtasks', 'attachments', 'tags'))

    def call(op, **args):
        req = urllib.request.Request(f'http://{old}/api/call', json.dumps(dict(op=op, **args)).encode(),
                                     {'Content-Type': 'application/json', 'X-Lists': '1'})
        with urllib.request.urlopen(req, timeout=3) as reply:
            return json.load(reply)

    repeating = next(row for row in rows if row['repeat'] and row['due'])
    call('complete', id=repeating['id'])
    skipped = call('quickAdd', text='Completed parity: declined', scope='inbox')
    call('wontDo', id=skipped['id'])
    rows = json.loads(read(old, '/api/tasks?scope=completed')[2])
    assert any(row['log'] and row['undoable'] for row in rows), rows
    assert any(row['id'] == skipped['id'] and row['wont'] for row in rows), rows
    assert any(row['done'] and not row['log'] and not row['wont'] for row in rows), rows
    compare('completed', 'completed')
    declined = compare('wontdo', 'wontdo')
    assert skipped['id'] in {row['id'] for row in declined} and all(row['wont'] for row in declined)

    trashed = [call('quickAdd', text=f'Trash parity: {title}', scope='inbox') for title in ('z', 'a')]
    for row in trashed:
        call('delete', id=row['id'])
    rows = compare('trash', 'trash')
    ids = [row['id'] for row in rows if row['id'] in {task['id'] for task in trashed}]
    assert ids == [task['id'] for task in reversed(trashed)] and all(row['deleted'] for row in rows)

    project = call('quickAdd', text='Upcoming parity: project', scope='inbox')
    call('setProject', id=project['id'], value=True)
    call('setStart', id=project['id'], value='2099-03-01')
    call('setDue', id=project['id'], value='2099-03-05')
    child = call('addSubtask', parent=project['id'], title='Upcoming parity: child')
    upcoming = compare('upcoming', 'upcoming')
    row = next(row for row in upcoming if row['id'] == child['id'])
    assert row['parentTitle'] == project['title'] and row['start'] is None and row['due'] is None
    assert (row['effectiveStart'], row['effectiveDue']) == ('2099-03-01', '2099-03-05')
    assert all(row['id'] != project['id'] for row in upcoming)

    call('setKeepDone', value=300)
    call('setDue', id=child['id'], value='2099-03-02')
    call('setRepeat', id=child['id'], value={'freq': 'daily', 'interval': 1})
    call('complete', id=child['id'])
    scope = f"project:{project['id']}"
    rows = compare(scope, scope)
    assert any(row['log'] and row['undoable'] for row in rows)
    assert any(row['id'] == child['id'] and row['due'] == '2099-03-03' for row in rows)
    call('setKeepDone', value=0)
    assert [row['id'] for row in compare(scope, scope)] == [child['id']]
