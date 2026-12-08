from contextlib import ExitStack, closing
from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib
import json
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

rust, go, demo_fixture, go_cli = map(lambda arg: Path(arg).resolve(), sys.argv[1:])
headers = ('Content-Type', 'Cache-Control', 'Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy')
paths = ('/healthz', '/manifest.json', '/sw.js', '/favicon.ico', '/apple-touch-icon.png',
         '/icon.svg', '/icon-32.png', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/')
with ExitStack() as stack:
    scratch = Path(stack.enter_context(TemporaryDirectory()))
    data = scratch / 'data'
    shutil.copytree(demo_fixture, data)
    with sqlite3.connect(data / 'lists.sqlite') as db:
        db.execute('''INSERT INTO fields (kind,id,field,value,stamp,dirty)
                   VALUES ('settings','app','keep_done','0','000000000001-0000-aaaaaaaaaaaa',0)
                   ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value''')
    db.close()

    def serve(binary, folder=None, password=None, write=False, store=data):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            addr = f'127.0.0.1:{sock.getsockname()[1]}'
        env = {'TZ': 'UTC', 'TMPDIR': str(scratch), 'LISTS_WEB_LISTEN': addr, 'LISTS_WEB_DATA': str(store), 'LISTS_SYNC': 'off'}
        if folder is not None:
            env.update(LISTS_SYNC='folder', LISTS_SYNC_PATH=str(folder))
        if password is not None:
            env.update(LISTS_WEB_PASSWORD=password, LISTS_WEB_URL='https://lists.example.org')
        if binary == go:
            env['LISTS_GO_PREVIEW_DATA'] = str(store)
            if write:
                env['LISTS_GO_PREVIEW_WRITE'] = '1'
        proc = subprocess.Popen([binary], env=env, stdout=subprocess.DEVNULL)

        def stop():
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=5)
        stack.callback(stop)
        for _ in range(25):
            if proc.poll() is not None:
                break
            if subprocess.run([binary, 'healthcheck'], env=env, capture_output=True).returncode == 0:
                return addr, stop
            time.sleep(.1)
        raise RuntimeError(f'{binary.name} did not become ready')

    def read(addr, path):
        with urllib.request.urlopen(f'http://{addr}{path}', timeout=3) as reply:
            return reply.status, [reply.headers.get_all(key) for key in headers], reply.read()

    fresh = scratch / 'fresh'
    fresh.mkdir(mode=0o700)
    _, stop_fresh = serve(go, password=uuid.uuid4().hex, write=True, store=fresh)
    stop_fresh()
    with closing(sqlite3.connect(f'file:{fresh}/lists.sqlite?mode=ro', uri=True)) as db:
        assert db.execute('PRAGMA journal_mode').fetchone() == ('wal',)
        assert db.execute('SELECT id FROM lists').fetchall() == [('inbox',)]
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone() == ('2',)
    fresh_rust, stop_fresh_rust = serve(rust, store=fresh)
    assert json.loads(read(fresh_rust, '/api/tasks?scope=inbox')[2]) == []
    stop_fresh_rust()
    print('PASS: Go initializes a private empty volume; Rust reopens the WAL database and reads Inbox')

    legacy = scratch / 'legacy'
    shutil.copytree(demo_fixture, legacy)
    with closing(sqlite3.connect(legacy / 'lists.sqlite')) as db:
        device = db.execute("SELECT value FROM meta WHERE key='device'").fetchone()
        db.executescript("UPDATE meta SET value='0' WHERE key='schema_version'; "
                         "DELETE FROM meta WHERE key='derived_version'; DROP TABLE tasks")
    password = uuid.uuid4().hex
    blocked = legacy / 'backups'
    blocked.write_bytes(b'not a backup directory')
    refused = subprocess.run([go], capture_output=True, timeout=5, env={
        'LISTS_WEB_LISTEN': '127.0.0.1:0', 'LISTS_GO_PREVIEW_DATA': str(legacy),
        'LISTS_GO_PREVIEW_WRITE': '1', 'LISTS_WEB_PASSWORD': password})
    assert refused.returncode != 0 and b'backup before migration' in refused.stderr, refused.stderr
    with closing(sqlite3.connect(legacy / 'lists.sqlite')) as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone() == ('0',)
        assert db.execute("SELECT count(*) FROM sqlite_schema WHERE name='tasks'").fetchone() == (0,)
    blocked.unlink()
    _, stop_legacy = serve(go, password=password, write=True, store=legacy)
    stop_legacy()
    with closing(sqlite3.connect(legacy / 'lists.sqlite')) as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone() == ('2',), 'legacy startup did not migrate before readiness'
        assert db.execute("SELECT value FROM meta WHERE key='device'").fetchone() == device
        assert db.execute('SELECT count(*) FROM tasks').fetchone()[0] > 0
    backups = list((legacy / 'backups').glob('*.listsbackup'))
    assert len(backups) == 1, backups
    _, stop_legacy = serve(go, password=password, write=True, store=legacy)
    stop_legacy()
    assert list((legacy / 'backups').glob('*.listsbackup')) == backups
    restored_store = scratch / 'restored-legacy'
    subprocess.run([go_cli, restored_store, 'init'], check=True, timeout=5)
    subprocess.run([go_cli, restored_store, 'restore-backup', backups[0]], check=True, timeout=5)
    restored_addr, stop_restored = serve(rust, store=restored_store)
    legacy_addr, stop_migrated = serve(rust, store=legacy)
    assert json.loads(read(restored_addr, '/api/tasks?scope=all')[2]) == json.loads(read(legacy_addr, '/api/tasks?scope=all')[2])
    stop_restored()
    stop_migrated()
    print('PASS: startup upgrades legacy projections before readiness, backs up once, and Rust reads the restored tasks')

    old, stop_old = serve(rust)
    new, stop_new = serve(go)
    for path in paths:
        a, b = read(old, path), read(new, path)
        assert a[:2] == b[:2], (path, a[:2], b[:2])
        assert (a[2].replace(b'0.8.10', b'go-experiment') if path == '/' else a[2]) == b[2], path
    print(f'PASS: status, selected headers and bytes match on {len(paths)} public routes')

    def compare(scope, *args):
        path = f'/api/tasks?scope={scope}'
        rust_http, go_http = read(old, path), read(new, path)
        assert rust_http[:2] == go_http[:2], (path, rust_http[:2], go_http[:2])
        expected = json.loads(rust_http[2])
        assert json.dumps(json.loads(go_http[2]), sort_keys=True) == json.dumps(expected, sort_keys=True), scope
        assert expected and all(len(row) == 23 for row in expected)
        actual = json.loads(subprocess.check_output([go_cli, data, 'list-json', *args],
                                                    env={'TZ': 'UTC'}, timeout=5))
        assert len(actual) == len(expected), (scope, len(actual), len(expected))
        for got, want in zip(actual, expected, strict=True):
            assert json.dumps(got, sort_keys=True) == json.dumps(want, sort_keys=True), (scope, got, want)
        print(f'PASS: Go HTTP and CLI match all 23 Rust API fields in order on {len(expected)} {scope} tasks')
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
    call('delete', id=trashed[0]['id'])
    subprocess.run([go_cli, data, 'delete', trashed[1]['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    rows = compare('trash', 'trash')
    ids = [row['id'] for row in rows if row['id'] in {task['id'] for task in trashed}]
    assert ids == [task['id'] for task in reversed(trashed)] and all(row['deleted'] for row in rows)
    subprocess.run([go_cli, data, 'restore', trashed[1]['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    assert [row['id'] for row in compare('trash', 'trash')] == [trashed[0]['id']]
    restored = [row for row in compare('all') if row['id'] == trashed[1]['id']]
    assert len(restored) == 1 and not restored[0]['deleted']
    restored_id = restored[0]['id']
    for command, value in (('start', '2099-03-03'), ('due', '2099-03-04T09:15'), ('priority', '3')):
        subprocess.run([go_cli, data, command, restored_id, value], check=True, env={'TZ': 'UTC'}, timeout=5)
    updated = next(row for row in compare('all') if row['id'] == restored_id)
    assert (updated['start'], updated['due'], updated['priority']) == ('2099-03-03', '2099-03-04T09:15', 3)
    for command, bad in (('due', '2099-02-30'), ('start', '2099-03-03T24:00'), ('priority', '4')):
        result = subprocess.run([go_cli, data, command, restored_id, bad], capture_output=True,
                                env={'TZ': 'UTC'}, timeout=5)
        assert result.returncode != 0 and b'invalid' in result.stderr
    assert next(row for row in compare('all') if row['id'] == restored_id) == updated
    subprocess.run([go_cli, data, 'due', restored_id, ''], check=True, env={'TZ': 'UTC'}, timeout=5)
    assert next(row for row in compare('all') if row['id'] == restored_id)['due'] is None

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

    parent = call('quickAdd', text='Completion parity: parent', scope='inbox')
    open_child = call('addSubtask', parent=parent['id'], title='Completion parity: open')
    done_child = call('addSubtask', parent=parent['id'], title='Completion parity: already done')
    call('complete', id=done_child['id'])

    def task(task_id):
        return json.loads(read(old, f'/api/task?id={task_id}')[2])['task']

    previous = task(done_child['id'])
    subprocess.run([go_cli, data, 'complete', parent['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    completed = task(parent['id'])
    leaf = task(open_child['id'])
    assert completed['done'] and completed['subtasksDone'] == 2 and not completed['wont']
    assert completed['done'] == leaf['done'] and not leaf['wont']
    assert task(done_child['id']) == previous
    with closing(sqlite3.connect(data / 'lists.sqlite')) as db:
        query = 'SELECT id,done_stamp FROM tasks WHERE id IN (?,?,?) ORDER BY id'
        ids = parent['id'], open_child['id'], done_child['id']
        before = db.execute(query, ids).fetchall()
        assert len(before) == len(ids) and all(stamp for _, stamp in before)
        subprocess.run([go_cli, data, 'complete', parent['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
        assert db.execute(query, ids).fetchall() == before

    call('setRepeat', id=child['id'], value={'freq': 'daily', 'interval': 1, 'count': 3})
    recurring_subtask = call('addSubtask', parent=child['id'], title='Recurring parity: previously declined')
    call('wontDo', id=recurring_subtask['id'])
    original_subtask = task(recurring_subtask['id'])
    repeating_row = task(child['id'])
    from_day = repeating_row['due'][:10]
    log_id = str(uuid.uuid5(uuid.NAMESPACE_OID, f"{child['id']}|{from_day}"))
    subprocess.run([go_cli, data, 'complete', child['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    moved, record = task(child['id']), task(log_id)
    assert moved['done'] is None and moved['due'] == '2099-03-04' and moved['repeat']['count'] == 2
    assert record['log'] and record['undoable'] and record['done'] and record['due'] == repeating_row['due']
    assert task(recurring_subtask['id'])['done'] is None
    call('reopen', id=log_id)
    assert task(child['id']) == repeating_row and task(log_id)['done'] is None
    assert task(recurring_subtask['id']) == original_subtask
    print('PASS: Rust undoes a recurring occurrence completed by Go')

    call('complete', id=child['id'])
    assert task(log_id)['undoable'] and task(recurring_subtask['id'])['done'] is None
    subprocess.run([go_cli, data, 'undo-close', log_id], check=True, env={'TZ': 'UTC'}, timeout=5)
    assert task(child['id']) == repeating_row and task(log_id)['done'] is None
    assert task(recurring_subtask['id']) == original_subtask

    call('complete', id=child['id'])
    call('setDue', id=child['id'], value='2099-03-15')
    diverged, stale = task(child['id']), task(log_id)
    assert stale['done'] and not stale['undoable']
    subprocess.run([go_cli, data, 'undo-close', log_id], check=True, env={'TZ': 'UTC'}, timeout=5)
    assert task(child['id']) == diverged and task(log_id) == stale

    subprocess.run([go_cli, data, 'undo-close', parent['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    assert task(parent['id'])['done'] is None and task(open_child['id'])['done'] is None
    assert task(done_child['id']) == previous
    print('PASS: Go undoes Rust and Go closures and leaves a stale occurrence untouched')

    skipped = call('quickAdd', text='Completion parity: decline', scope='inbox')
    subprocess.run([go_cli, data, 'wont-do', skipped['id']], check=True, env={'TZ': 'UTC'}, timeout=5)
    declined = task(skipped['id'])
    assert declined['done'] and declined['wont']
    assert skipped['id'] in {row['id'] for row in compare('wontdo', 'wontdo')}
    print('PASS: Rust reads Go completion and decline, including subtree completion')

    matching = call('quickAdd', text='Фильтр: Отчёт', scope='inbox')
    other = call('quickAdd', text='Фильтр: Отчёт без тега', scope='inbox')
    for item in (matching, other):
        call('setNotes', id=item['id'], value='СВЕРКА')
        call('setDue', id=item['id'], value='2099-03-01')
        call('setPriority', id=item['id'], value=3)
    call('addTag', id=matching['id'], value='проверка')
    spec = {'status': 'open', 'list_ids': ['inbox'], 'tags': [' #ПРОВЕРКА '],
            'min_priority': 'high', 'text': 'ОТЧЁТ сверка'}
    ident = call('createFilter', name='Go parity criteria', spec=spec)['id']
    scope = f'filter:{ident}'
    assert [row['id'] for row in compare(scope, scope)] == [matching['id']]
    call('complete', id=matching['id'])
    call('updateFilter', id=ident, name='Go parity criteria', spec=dict(spec, status='done'))
    assert [row['id'] for row in compare(scope, scope)] == [matching['id']]
    call('deleteFilter', id=ident)
    fail = subprocess.run([go_cli, data, 'list-json', scope], capture_output=True, env={'TZ': 'UTC'}, timeout=5)
    assert fail.returncode != 0 and not fail.stdout and b'not found' in fail.stderr

    def go_mutation(*args):
        return subprocess.check_output([go_cli, data, *args], env={'TZ': 'UTC'}, timeout=5).decode().strip()

    malformed = subprocess.run([go_cli, data, 'filter-add', 'Invalid', '{"status":"invalid"}'],
                               env={'TZ': 'UTC'}, capture_output=True, timeout=5)
    assert malformed.returncode != 0 and b'invalid filter specification' in malformed.stderr
    ident = go_mutation('filter-add', '  Go-created filter  ', json.dumps(dict(spec, status='done')))
    uuid.UUID(ident)
    actual = f'filter:{ident}'
    assert [row['id'] for row in compare(actual, actual)] == [matching['id']]
    go_mutation('filter-edit', ident, 'Go-edited filter', json.dumps(dict(spec, status='all')))
    with closing(sqlite3.connect(data / 'lists.sqlite')) as db:
        stamp, = db.execute("SELECT max(stamp) FROM fields WHERE kind='filter' AND id=?", (ident,)).fetchone()
    go_mutation('filter-edit', ident, 'Go-edited filter', json.dumps(dict(spec, status='all')))
    with closing(sqlite3.connect(data / 'lists.sqlite')) as db:
        current, = db.execute("SELECT max(stamp) FROM fields WHERE kind='filter' AND id=?", (ident,)).fetchone()
        assert current == stamp
        name, = db.execute('SELECT name FROM filters WHERE id=?', (ident,)).fetchone()
        assert name == 'Go-edited filter'
    go_mutation('filter-delete', ident)
    for addr in (old, new):
        try:
            read(addr, f'/api/tasks?scope={actual}')
            raise AssertionError('HTTP API still sees a Go-deleted filter')
        except urllib.error.HTTPError as error:
            assert error.code == 404, error.code

    item = call('quickAdd', text='Attachment HTTP parity', scope='inbox')['id']

    def upload(name, body):
        query = urllib.parse.urlencode(dict(task=item, name=name))
        req = urllib.request.Request(f'http://{old}/api/upload?{query}', body,
                                     {'Content-Type': 'application/octet-stream', 'X-Lists': '1'})
        with urllib.request.urlopen(req, timeout=3) as reply:
            return f"/api/file?task={item}&id={json.load(reply)['id']}"

    attachment_headers = (*headers, 'Content-Disposition', 'Accept-Ranges', 'Content-Range')

    def file_reply(addr, path, method, range_):
        req = urllib.request.Request(f'http://{addr}{path}', method=method,
                                     headers={'Range': range_} if range_ else {})
        try:
            reply = urllib.request.urlopen(req, timeout=3)
        except urllib.error.HTTPError as error:
            reply = error
        with reply:
            status = reply.getcode()
            assert status is not None
            body = reply.read()
            if status >= 400 and reply.headers.get_content_type() == 'application/json':
                body = json.loads(body)
            fields = (*attachment_headers, 'Content-Length') if status < 400 else attachment_headers
            return status, [reply.headers.get_all(key) for key in fields], body

    digits = upload('Файл 01.txt', b'0123456789')
    image = upload('photo.png', b'png bytes') + '&view=1'
    download = upload('page.html', b'<p>download only</p>') + '&view=1'
    empty = upload('empty.txt', b'')
    cases = (
        (digits, 'GET', '', 200, b'0123456789'),
        (digits, 'HEAD', '', 200, b''),
        (digits, 'GET', 'bytes=2-4', 206, b'234'),
        (digits, 'GET', 'bytes=8-', 206, b'89'),
        (digits, 'GET', 'bytes=-3', 206, b'789'),
        (digits, 'GET', 'bytes=0-100', 206, b'0123456789'),
        (digits, 'GET', 'bytes=0-1,3-5', 200, b'0123456789'),
        (digits, 'GET', 'bytes=abc', 200, b'0123456789'),
        (digits, 'GET', 'bytes=20-', 416, {'error': 'range not satisfiable'}),
        (digits, 'GET', 'bytes=5-3', 416, {'error': 'range not satisfiable'}),
        (empty, 'GET', 'bytes=0-', 416, {'error': 'range not satisfiable'}),
        (image, 'GET', 'bytes=0-2', 206, b'png'),
        (download, 'GET', '', 200, b'<p>download only</p>'),
        (f'/api/file?task={item}&id=unknown', 'GET', '', 404, {'error': 'no such attachment'}),
    )
    for path, method, range_, status, body in cases:
        want = file_reply(old, path, method, range_)
        assert (want[0], want[2]) == (status, body), (method, range_, want)
        got = file_reply(new, path, method, range_)
        assert got == want, (path, method, range_, got, want)
    print(f'PASS: Rust and Go match {len(cases)} local attachment HTTP cases: download, preview, HEAD and ranges')

    note = '# План 😀\n\n**важно** и *срочно*, см. [сайт](https://example.org)\n\n| а | б |\n|---|---|\n| **1** | 2 |'
    call('setNotes', id=item, value=note)
    children = [call('addSubtask', parent=item, title=f'Detail: {title}')['id'] for title in ('z', 'a')]
    call('complete', id=children[0])
    for detail_id in (item, *children, trashed[0]['id']):
        path = f'/api/task?id={detail_id}'
        want = read(old, path)
        card = json.loads(want[2])
        if detail_id == item:
            assert card['task']['notes'] == note and card['tables'] and card['markdown']
            assert [row['id'] for row in card['subtasks']] == children and card['subtasks'][0]['done']
            assert len(card['attachments']) == 4 and all(a['present'] for a in card['attachments'])
            assert {a['preview'] for a in card['attachments']} == {None, 'image'}
        assert card['task']['id'] == detail_id
        got = read(new, path)
        assert got[:2] == want[:2], (path, got[:2], want[:2])
        assert json.dumps(json.loads(got[2]), sort_keys=True) == json.dumps(card, sort_keys=True), (path, json.loads(got[2]), card)
    path = '/api/task?id=not-present'
    want = file_reply(old, path, 'GET', '')
    assert want[0] == 404 and file_reply(new, path, 'GET', '') == want
    print('PASS: Go task detail matches live Rust for child order, attachments, UTF-16 notes, trash and missing IDs')

    call('setKeepDone', value=0)
    call('setTodaySort', value='priority')
    call('setDue', id=item, value='2000-01-01')
    variant = go_mutation('filter-add', 'Overview example', json.dumps({'status': 'all'}))
    path = '/api/overview'
    want = read(old, path)
    overview = json.loads(want[2])
    assert overview['lists'] and overview['projects'] and overview['tags']
    assert any(entry['id'] == variant and entry['open'] > 0 for entry in overview['filters'])
    assert all(overview['counts'][key] > 0 for key in ('inbox', 'today', 'overdue', 'upcoming', 'trash'))
    assert overview['todaySort'] == 'priority' and overview['keepDone'] == 0 and overview['keptFor'] is None
    assert not overview['sync']['configured']
    got = read(new, path)
    assert got[:2] == want[:2], (path, got[:2], want[:2])
    assert json.dumps(json.loads(got[2]), sort_keys=True) == json.dumps(overview, sort_keys=True), (json.loads(got[2]), overview)
    print('PASS: Go overview matches live Rust on lists, projects, tags, filters, five counts, settings and offline status')

    call('setKeepDone', value=300)
    just_done = call('quickAdd', text='Overview expiry fixture', scope='inbox')['id']
    call('complete', id=just_done)
    a, b = [json.loads(read(addr, path)[2]) for addr in (old, new)]
    assert a['keepDone'] == b['keepDone'] == 300
    assert 0 < b['keptFor'] <= a['keptFor'] <= 301 and a['keptFor'] - b['keptFor'] <= 1, (a['keptFor'], b['keptFor'])
    print('PASS: overview reports the completion expiry within one second of Rust')

    call('setKeepDone', value=0)
    task_list = go_mutation('list-add', 'Scoped views fixture')
    list_tasks = [go_mutation('add', task_list, title) for title in ('zebra', 'альфа', 'Alpha', 'Álpha')]
    go_mutation('list-set', task_list, 'sort', 'title')
    go_mutation('list-set', task_list, 'show_done', 'true')
    call('complete', id=list_tasks[2])
    go_mutation('tag-add', list_tasks[0], 'ScopeFixture')
    go_mutation('tag-add', list_tasks[1], 'ScopeFixture')
    go_mutation('tag-add', list_tasks[2], 'ScopeFixture')
    go_mutation('priority', list_tasks[1], '3')
    today = time.strftime('%Y-%m-%d', time.gmtime())
    call('setDue', id=list_tasks[0], value=today)
    call('setDue', id=list_tasks[1], value='2000-01-01')
    call('setTodaySort', value='title')
    call('setTitle', id=children[0], value='ФОНАРЬ ребёнок')
    call('setTitle', id=children[1], value='Лампа')
    for scope in ('inbox', f'list:{task_list}', 'tag:#ScopeFixture', 'search: фонарь ', 'search:attachment HTTP parity', 'today', 'search: '):
        path = '/api/tasks?' + urllib.parse.urlencode(dict(scope=scope))
        want = read(old, path)
        entries = json.loads(want[2])
        match scope.split(':', 1)[0]:
            case 'inbox': assert entries and all(t['list'] == 'inbox' for t in entries)
            case 'list': assert {t['id'] for t in entries} == set(list_tasks) and entries[-1]['done']
            case 'tag': assert [t['id'] for t in entries] == [list_tasks[1], list_tasks[0]]
            case 'search':
                if 'фонарь' in scope:
                    assert len(entries) == 1 and entries[0]['id'] == item
                    assert [child['id'] for child in entries[0]['found']] == [children[0]]
                elif 'attachment HTTP parity' in scope:
                    assert len(entries) == 1 and entries[0]['id'] == item and entries[0]['found'] == []
                else:
                    assert not entries
            case 'today':
                groups = {t['id']: t['todayGroup'] for t in entries}
                assert groups[list_tasks[1]] == 'overdue' and groups[list_tasks[0]] == 'current'
        got = read(new, path)
        assert got[:2] == want[:2], (scope, got[:2], want[:2])
        assert json.dumps(json.loads(got[2]), sort_keys=True) == json.dumps(entries, sort_keys=True), scope
    print('PASS: Go matches Rust for Inbox, List, Tag, Search (including matches in children), and Today sections')

    path = '/api/tasks?scope=today'
    call('setDue', id=list_tasks[3], value=today)
    call('setTodaySort', value='manual')
    before = [row['id'] for row in json.loads(read(old, path)[2]) if row['todayGroup'] == 'current']
    assert len(before) >= 2
    call('moveTodayTasks', group='current', ids=[before[-1]], after=None)
    want, got = [json.loads(read(addr, path)[2]) for addr in (old, new)]
    assert [row['id'] for row in want if row['todayGroup'] == 'current'] == [before[-1], *before[:-1]]
    assert json.dumps(got, sort_keys=True) == json.dumps(want, sort_keys=True)
    path = '/api/tasks?scope=list:missing'
    want = file_reply(old, path, 'GET', '')
    assert want[0] == 404 and file_reply(new, path, 'GET', '') == want
    print('PASS: Go matches Rust for saved manual Today order and missing lists')

    stop_old()
    folder = data.parent / 'remote'
    folder.mkdir()
    subprocess.run([go_cli, 'folder-init', folder], check=True, env={'TZ': 'UTC'}, timeout=5)
    vault = folder / 'lists' / 'vault.json'
    original = vault.read_bytes()
    vault.write_text('{"format":99}')
    old, stop_old = serve(rust, folder)
    path = '/api/overview'

    def sync_status(addr):
        return json.loads(read(addr, path)[2])['sync']

    def observe_sync(condition):
        deadline = time.monotonic() + 8
        while True:
            status = sync_status(old)
            if condition(status):
                return status
            assert time.monotonic() < deadline, status
            time.sleep(.05)

    stuck = observe_sync(lambda status: status['lastError'])
    assert stuck['configured'] and stuck['pending'] > 0 and stuck['attachmentsWaiting'] > 0 and stuck['lastOk'] is None
    assert sync_status(new) == stuck
    repaired = vault.with_suffix('.tmp')
    repaired.write_bytes(original)
    repaired.replace(vault)
    call('sync')
    recovered = observe_sync(lambda status: not status['pending'] and not status['attachmentsWaiting'] and status['lastOk'])
    assert recovered['lastError'] is None and sync_status(new) == recovered
    print('PASS: Go reports Rust worker backlog, attachment wait, failure and recovery from the shared store')

    stop_old()
    stop_new()
    login_phrase = 'local auth fixture'
    old, stop_old = serve(rust, password=login_phrase)
    new, stop_new = serve(go, password=login_phrase)

    def auth_request(addr, path, body=None, **headers):
        if body is not None:
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(f'http://{addr}{path}', data=body, headers=headers)
        try:
            reply = urllib.request.urlopen(req, timeout=3)
        except urllib.error.HTTPError as error:
            reply = error
        with reply:
            return reply.status, reply.headers, json.load(reply) if reply.headers.get_content_type() == 'application/json' else reply.read()

    login = json.dumps({'password': login_phrase}).encode()
    invalid = b'{"password":"different fixture value"}'
    for addr in (old, new):
        status, _, methods = auth_request(addr, '/auth/methods')
        assert (status, methods) == (200, {'password': True, 'oidc': False}), (status, methods)
        assert auth_request(addr, '/healthz')[0] == 200
        assert auth_request(addr, '/api/overview')[::2] == (401, {'error': 'login required'})
        assert auth_request(addr, '/api/login', b'x'*4097)[::2] == (413, {'error': 'too large'})
        assert auth_request(addr, '/api/login', invalid)[::2] == (401, {'error': 'wrong password'})
        status, h, result = auth_request(addr, '/api/login', login)
        assert (status, result) == (200, {'ok': True})
        cookie, *attrs = h['Set-Cookie'].split('; ')
        assert cookie.startswith('lists_session=') and len(cookie.removeprefix('lists_session=')) == 64
        assert set(attrs) == {'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=2592000', 'Secure'}
        assert auth_request(addr, '/api/overview', Cookie=cookie)[0] == 200
        assert auth_request(addr, '/api/logout', b'', Cookie=cookie)[::2] == (400, {'error': 'missing X-Lists header'})
        assert auth_request(addr, '/api/logout', b'', **{'Cookie': cookie, 'X-Lists': '1'})[::2] == (200, {'ok': True})
        assert auth_request(addr, '/api/overview', Cookie=cookie)[::2] == (401, {'error': 'login required'})
        for _ in range(5):
            assert auth_request(addr, '/api/login', invalid)[0] == 401
        status, h, result = auth_request(addr, '/api/login', login)
        assert (status, result) == (429, {'error': 'too many failed logins'}) and 1 <= int(h['Retry-After']) <= 61
    print('PASS: Rust and Go agree on password login, session cookies, logout, body limit and throttling')

    # A write must stay absent even with a session unless explicitly enabled.
    stop_new()
    new, stop_new = serve(go, password=login_phrase)
    status, h, _ = auth_request(new, '/api/login', login)
    assert status == 200
    cookie = h['Set-Cookie'].split(';', 1)[0]
    rename = json.dumps(dict(op='setTitle', id=item, value='Go HTTP edit')).encode()
    assert auth_request(new, '/api/call', rename, **{'Cookie': cookie, 'X-Lists': '1'})[0] == 404
    assert auth_request(new, '/api/import', b'{}', **{'Cookie': cookie, 'X-Lists': '1'})[0] == 404
    assert auth_request(new, '/api/export?list=inbox', Cookie=cookie)[0] == 200
    stop_new()
    new, stop_new = serve(go, password=login_phrase, write=True)
    stop_old()
    old, stop_old = serve(rust, password=login_phrase)
    assert auth_request(new, '/api/call', rename, **{'X-Lists': '1'})[::2] == (401, {'error': 'login required'})

    def signed_in(addr):
        status, h, _ = auth_request(addr, '/api/login', login)
        assert status == 200
        return h['Set-Cookie'].split(';', 1)[0]

    editor = signed_in(new)
    other = signed_in(new)
    rust_cookie = signed_in(old)
    card = f'/api/task?id={item}'
    before = auth_request(old, card, Cookie=rust_cookie)[2]
    assert isinstance(before, dict)
    assert before['task']['title'] == 'Attachment HTTP parity'
    assert auth_request(new, '/api/call', rename, Cookie=editor)[::2] == (400, {'error': 'missing X-Lists header'})
    writes = {'Cookie': editor, 'X-Lists': '1'}
    invalid_title = json.dumps(dict(op='setTitle', id=item, value='  ')).encode()
    assert auth_request(new, '/api/call', invalid_title, **writes)[::2] == (400, {'error': 'invalid: title is empty'})
    assert auth_request(old, card, Cookie=rust_cookie)[2] == before
    assert auth_request(new, '/api/call', rename, **writes)[::2] == (200, {'ok': True})
    after = auth_request(old, card, Cookie=rust_cookie)[2]
    before['task']['title'] = 'Go HTTP edit'
    for child in before['subtasks']:
        child['parentTitle'] = 'Go HTTP edit'
    assert after == before, (after, before)
    undo = b'{"op":"undo"}'
    assert auth_request(new, '/api/call', undo, **{'Cookie':other, 'X-Lists':'1'})[::2] == (200, {'changed': 0})
    assert auth_request(new, '/api/call', undo, **writes)[::2] == (200, {'changed': 1})
    before['task']['title'] = 'Attachment HTTP parity'
    for child in before['subtasks']:
        child['parentTitle'] = 'Attachment HTTP parity'
    assert auth_request(old, card, Cookie=rust_cookie)[2] == before
    print('PASS: authenticated Go rename and per-session undo are read back by Rust; default, unauthenticated, CSRF and blank-title cases refuse writes')

    def edit(op, task=item, **args):
        return auth_request(new, '/api/call', json.dumps(dict(op=op, id=task, **args)).encode(), **writes)

    def rust_task(id_=item):
        detail = auth_request(old, f'/api/task?id={id_}', Cookie=rust_cookie)[2]
        assert isinstance(detail, dict)
        return detail['task']

    baseline = rust_task()
    assert edit('setDue', value='2099-02-30')[0] == 400
    assert rust_task() == baseline
    cases = (
        ('setNotes', 'notes', 'Новое **примечание** 😀'),
        ('setStart', 'start', '2099-02-08'),
        ('setDue', 'due', '2099-02-10T09:45'),
        ('setRemind', 'remind', '2099-02-09T08:00'),
        ('setPriority', 'priority', 3),
    )
    for op, field, value in cases:
        assert edit(op, value=value)[::2] == (200, {'ok': True}), op
        assert rust_task()[field] == value
    assert edit('setRemind', value=None)[0] == 200
    assert rust_task()['remind'] is None
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task()['remind'] == cases[3][2]

    for operation, declined in (('complete', False), ('wontDo', True)):
        task_id = go_mutation('add', 'inbox', 'Go HTTP close fixture')
        status, _, result = edit(operation, task_id)
        expected = rust_task(task_id)
        assert expected['done'] and expected['wont'] is declined
        assert (status, result) == (200, expected)
        assert edit('undo')[::2] == (200, {'changed': 1})
        assert rust_task(task_id)['done'] is None
    print('PASS: Rust reads Go notes, task dates, priority, completion, decline and their tested undo transitions')

    task_id = go_mutation('add', 'inbox', 'Go HTTP repeating close fixture')
    go_mutation('due', task_id, '2099-02-01')
    go_mutation('repeat', task_id, '{"freq":"daily","interval":1}')
    before_task = rust_task(task_id)
    status, _, result = edit('complete', task_id)
    after_task = rust_task(task_id)
    assert (status, result) == (200, after_task) and after_task['due'] == '2099-02-02' and after_task['done'] is None
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(task_id) == before_task
    print('PASS: Go returns the advanced recurring task and Rust reads it before and after session undo')

    task_id = go_mutation('add', 'inbox', 'Go HTTP tag fixture')
    assert edit('addTag', task_id, value='#СРОЧНО')[::2] == (200, {'ok': True}), 'addTag'
    assert rust_task(task_id)['tags'] == ['срочно']
    assert edit('addTag', task_id, value='two words')[0] == 400
    assert rust_task(task_id)['tags'] == ['срочно']
    assert edit('removeTag', task_id, value='СРОЧНО')[::2] == (200, {'ok': True})
    assert rust_task(task_id)['tags'] == []
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(task_id)['tags'] == ['срочно']
    print('PASS: Go tag mutations normalize Unicode, reject invalid names, and undo is visible in Rust')

    task_id = go_mutation('add', 'inbox', 'Go HTTP repeat fixture')
    go_mutation('due', task_id, '2099-01-31')
    rule = {'freq': 'monthly', 'interval': 1}
    assert edit('setRepeat', task_id, value=rule)[::2] == (200, {'ok': True}), 'setRepeat'
    anchored = rust_task(task_id)['repeat']
    assert anchored['freq'] == 'monthly' and anchored['monthday'] == 31
    assert edit('setRepeat', task_id, value='monthly')[0] == 400
    assert rust_task(task_id)['repeat'] == anchored
    assert edit('setRepeat', task_id, value=None)[0] == 200
    assert rust_task(task_id)['repeat'] is None
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(task_id)['repeat'] == anchored
    print('PASS: Go repeat edits preserve the monthly anchor and reject invalid rules; clear and undo are visible in Rust')

    task_id = go_mutation('add', 'inbox', 'Go HTTP trash fixture')
    baseline = rust_task(task_id)
    assert edit('delete', task_id)[::2] == (200, {'ok': True}), 'delete to trash'
    assert rust_task(task_id) == dict(baseline, deleted=True)
    assert edit('restore', task_id)[::2] == (200, {'ok': True})
    assert rust_task(task_id) == baseline
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(task_id) == dict(baseline, deleted=True)
    print('PASS: Go soft delete, restore and undo preserve task data in Rust')

    task_id = go_mutation('add', 'inbox', 'Go HTTP undo close fixture')
    go_mutation('due', task_id, '2099-02-01')
    go_mutation('repeat', task_id, '{"freq":"daily","interval":1}')
    baseline = rust_task(task_id)
    assert auth_request(old, '/api/call', json.dumps(dict(op='complete', id=task_id)).encode(),
                        Cookie=rust_cookie, **{'X-Lists': '1'})[0] == 200
    assert rust_task(task_id)['due'] == '2099-02-02'
    assert edit('undoClose', task_id)[::2] == (200, {'ok': True}), 'undoClose of Rust recurrence'
    assert rust_task(task_id) == baseline
    print('PASS: Go HTTP undoClose restores the occurrence closed by the Rust server')

    parent = go_mutation('add', 'inbox', 'Go HTTP parent fixture')
    status, _, existing = auth_request(old, '/api/call', json.dumps(dict(op='addSubtask', parent=parent, title='First')).encode(),
                                      Cookie=rust_cookie, **{'X-Lists': '1'})
    assert status == 200 and isinstance(existing, dict)
    status, _, added = edit('addSubtask', parent=parent, title='Вторая 😀')
    assert status == 200 and isinstance(added, dict), 'addSubtask'
    id_ = added['id']
    assert added == rust_task(id_) and added['parent'] == parent
    detail = auth_request(old, f'/api/task?id={parent}', Cookie=rust_cookie)[2]
    assert isinstance(detail, dict) and [t['id'] for t in detail['subtasks']] == [existing['id'], id_]
    assert edit('addSubtask', parent=id_, title='Too deep')[0] == 400
    assert edit('addSubtask', parent=parent, title=' ')[0] == 400
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(id_) == dict(added, deleted=True)
    assert rust_task(existing['id']) == existing
    print('PASS: Go adds a subtask after the Rust sibling, validates parent depth and title, and undoes creation')

    list_ = go_mutation('list-add', 'Go HTTP entry fixture')
    existing = go_mutation('add', list_, 'Existing')
    scope = f'list:{list_}'
    text = 'Проверить 01.02.2099 #СРОЧНО !'
    status, _, added = edit('quickAdd', scope=scope, text=text)
    assert status == 200 and isinstance(added, dict), 'quickAdd to list'
    id_ = added['id']
    assert added == rust_task(id_) and added['list'] == list_
    assert (added['title'], added['due'], added['tags'], added['priority']) == ('Проверить', '2099-02-01', ['срочно'], 1)
    path = '/api/tasks?' + urllib.parse.urlencode(dict(scope=scope))
    entries = auth_request(old, path, Cookie=rust_cookie)[2]
    assert isinstance(entries, list) and [t['id'] for t in entries] == [id_, existing]
    assert edit('quickAdd', scope=scope, text='   ')[0] == 400
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(id_) == dict(added, deleted=True)
    status, _, rust_added = auth_request(old, '/api/call', json.dumps(dict(op='quickAdd', scope=scope, text=text)).encode(),
                                        Cookie=rust_cookie, **{'X-Lists': '1'})
    assert status == 200 and isinstance(rust_added, dict) and dict(added, id=rust_added['id']) == rust_added
    print('PASS: Go quick entry to a list parses dates and tags, inserts first and supports undo')

    project = go_mutation('add-project', list_, 'Go HTTP project entry fixture')
    first_child = go_mutation('add-child', project, 'Existing project task')
    scope = f'project:{project}'
    text = 'Проект 01.02.2099 #СРОЧНО ! @Inbox'
    status, _, added = edit('quickAdd', scope=scope, text=text)
    assert status == 200 and isinstance(added, dict), 'quickAdd to project'
    id_ = added['id']
    assert added == rust_task(id_) and added['list'] == list_ and added['parent'] == project
    assert (added['title'], added['due'], added['tags'], added['priority']) == ('Проект @Inbox', '2099-02-01', ['срочно'], 1)
    path = '/api/tasks?' + urllib.parse.urlencode(dict(scope=scope))
    entries = auth_request(old, path, Cookie=rust_cookie)[2]
    assert isinstance(entries, list) and [t['id'] for t in entries] == [id_, first_child]
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(id_) == dict(added, deleted=True)
    status, _, rust_added = auth_request(old, '/api/call', json.dumps(dict(op='quickAdd', scope=scope, text=text)).encode(),
                                        Cookie=rust_cookie, **{'X-Lists': '1'})
    assert status == 200 and isinstance(rust_added, dict) and dict(added, id=rust_added['id']) == rust_added
    print('PASS: Go project quick entry keeps the project list and fields, inserts first and supports undo')

    moved = go_mutation('add', 'inbox', 'Go HTTP move fixture')
    baseline = rust_task(moved)
    assert edit('moveToProject', moved, project=project)[::2] == (200, {'ok': True}), 'moveToProject'
    projected = rust_task(moved)
    assert projected['list'] == list_ and projected['parent'] == project
    entries = auth_request(old, path, Cookie=rust_cookie)[2]
    assert isinstance(entries, list) and entries[-1]['id'] == moved
    assert edit('moveToProject', moved, project=project)[0] == 200
    assert edit('moveToProject', moved, project=first_child)[0] == 400
    assert rust_task(moved) == projected
    assert edit('moveToList', moved, list=list_)[::2] == (200, {'ok': True})
    assert rust_task(moved)['parent'] is None
    entries = auth_request(old, f'/api/tasks?scope=list:{list_}', Cookie=rust_cookie)[2]
    assert isinstance(entries, list) and entries[-1]['id'] == moved
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(moved) == projected
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(moved) == baseline
    print('PASS: Go HTTP moves append in both destinations, reject a non-project, and undo restores Rust projections')

    name = 'Go HTTP список'
    status, _, added = edit('createList', name=' '+name+' ')
    assert status == 200 and isinstance(added, dict), 'createList'
    id_ = added['id']
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict) and overview['lists'][-1] == added and added['name'] == name
    assert edit('createList', name='  ')[0] == 400
    for op, key, value in (('renameList', 'name', 'Renamed'), ('setListColor', 'color', '#446688'), ('setListSort', 'sort', 'priority')):
        assert edit(op, id_, value=value)[::2] == (200, {'ok': True}), op
        added[key] = value
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict) and overview['lists'][-1] == added
    assert edit('renameList', id_, value=' ')[0] == 400
    assert edit('renameList', 'missing', value='No')[0] == 404
    print('PASS: Go list creation and edits match Rust readback, including order, defaults and refused inputs')

    parent = go_mutation('add', 'inbox', 'Go reopen fixture')
    child = go_mutation('add-child', parent, 'Keep this child closed')
    assert edit('wontDo', parent)[0] == 200
    closed, closed_child = rust_task(parent), rust_task(child)
    assert closed['done'] and closed_child['done'] and closed['wont'] and closed_child['wont']
    assert edit('reopen', parent)[::2] == (200, {'ok': True}), 'reopen'
    assert rust_task(parent) == dict(closed, done=None, wont=False)
    assert rust_task(child) == closed_child
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert rust_task(parent) == closed and rust_task(child) == closed_child
    print('PASS: Go reopen clears only the parent closure; session undo and Rust readback preserve the child')

    title = 'Go reopen occurrence fixture'
    repeated = go_mutation('add', 'inbox', title)
    go_mutation('due', repeated, '2099-02-01')
    go_mutation('repeat', repeated, '{"freq":"daily","interval":1}')
    baseline = rust_task(repeated)
    assert edit('complete', repeated)[0] == 200 and rust_task(repeated)['due'] == '2099-02-02'
    entries = auth_request(old, '/api/tasks?scope=completed', Cookie=rust_cookie)[2]
    assert isinstance(entries, list)
    log, = [t for t in entries if t['title'] == title and t['log'] and t['undoable']]
    assert edit('reopen', log['id'])[::2] == (200, {'ok': True})
    assert rust_task(repeated) == baseline
    print('PASS: Go reopen on a recurring log restores its source task in Rust')

    doomed_list = go_mutation('list-add', 'Go HTTP delete list fixture')
    doomed = go_mutation('add', doomed_list, 'Move to trash')
    child = go_mutation('add-child', doomed, 'Keep the child data')
    baseline, baseline_child = rust_task(doomed), rust_task(child)
    assert edit('deleteList', 'inbox')[0] == 400, 'protect Inbox from deleteList'
    assert rust_task(parent) == closed
    assert edit('deleteList', doomed_list)[::2] == (200, {'ok': True}), 'deleteList'
    assert edit('deleteList', doomed_list)[0] == 404
    reference_list = go_mutation('list-add', 'Rust HTTP delete list fixture')
    reference_task = go_mutation('add', reference_list, baseline['title'])
    reference_child = go_mutation('add-child', reference_task, baseline_child['title'])
    assert auth_request(old, '/api/call', json.dumps(dict(op='deleteList', id=reference_list)).encode(),
                        Cookie=rust_cookie, **{'X-Lists': '1'})[0] == 200
    after, after_child = rust_task(doomed), rust_task(child)
    expected, expected_child = rust_task(reference_task), rust_task(reference_child)
    assert after['deleted'] and after_child['title'] == baseline_child['title']
    assert dict(after, id=reference_task) == expected, (after, expected)
    assert dict(after_child, id=reference_child, parent=reference_task) == expected_child, (after_child, expected_child)
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict)
    assert {'inbox', doomed_list, reference_list} & {l['id'] for l in overview['lists']} == {'inbox'}
    print('PASS: Go deleteList protects Inbox and trashes the root without purging child data')

    def rust_scope(scope):
        result = auth_request(old, f'/api/tasks?scope={scope}', Cookie=rust_cookie)[2]
        assert isinstance(result, list)
        return result

    trashed = {row['id'] for row in rust_scope('trash')}
    live = go_mutation('add', 'inbox', 'Keep this live task')
    assert trashed and doomed in trashed
    assert edit('emptyTrash')[::2] == (200, {'removed': len(trashed)}), 'emptyTrash'
    assert rust_scope('trash') == []
    assert all(auth_request(old, f'/api/task?id={id_}', Cookie=rust_cookie)[0] == 404 for id_ in trashed)
    assert rust_task(live)['title'] == 'Keep this live task'
    assert edit('emptyTrash')[::2] == (200, {'removed': 0})
    print('PASS: Go emptyTrash removes exactly the Rust trash entries and preserves active tasks')

    def close_in_zone(zone):
        id_ = go_mutation('add', 'inbox', 'Go completed cutoff fixture')
        status, _, result = auth_request(new, '/api/call', json.dumps(dict(op='complete', id=id_)).encode(),
                                         **writes, **{'X-Lists-Zone': str(zone)})
        assert status == 200 and isinstance(result, dict)
        return id_, result['done'][:10]

    earlier, first_day = close_in_zone(-840)
    same_day, cutoff = close_in_zone(840)
    assert first_day < cutoff
    before = rust_scope('completed')
    for malformed in ('', '2099-02-30', 123):
        assert edit('clearCompleted', before=malformed)[0] == 400
        assert rust_scope('completed') == before
    eligible = {row['id'] for row in before if row['done'][:10] < cutoff}
    assert earlier in eligible and same_day not in eligible
    assert edit('clearCompleted', before=cutoff)[::2] == (200, {'removed': len(eligible)}), 'clearCompleted'
    retained = rust_scope('completed')
    assert retained == [row for row in before if row['id'] not in eligible]
    assert edit('clearCompleted')[::2] == (200, {'removed': len(retained)})
    assert rust_scope('completed') == [] and rust_scope('trash') == []
    assert rust_task(live)['title'] == 'Keep this live task'
    print('PASS: Go clearCompleted validates the cutoff, preserves the boundary day, and bypasses trash')

    matching = go_mutation('add', 'inbox', 'Go HTTP saved filter task')
    assert edit('addTag', matching, value='FilterFixture')[0] == 200
    spec = {'tags': ['filterfixture'], 'status': 'open'}
    status, _, saved = edit('createFilter', name='Go HTTP filter', spec=spec)
    assert status == 200 and isinstance(saved, dict), 'createFilter'
    id_ = saved['id']
    assert [row['id'] for row in rust_scope(f'filter:{id_}')] == [matching]
    assert edit('updateFilter', id_, name='Invalid', spec={'status': 'invalid'})[0] == 400
    assert [row['id'] for row in rust_scope(f'filter:{id_}')] == [matching]
    assert edit('updateFilter', id_, name='Edited filter', spec={'tags': ['unmatched']})[::2] == (200, {'ok': True})
    assert rust_scope(f'filter:{id_}') == []
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict) and any(f['id'] == id_ and f['name'] == 'Edited filter' for f in overview['filters'])
    assert edit('deleteFilter', id_)[::2] == (200, {'ok': True})
    assert auth_request(old, f'/api/tasks?scope=filter:{id_}', Cookie=rust_cookie)[0] == 404
    print('PASS: Go saved filter creation, update and delete are visible in Rust, with malformed edits refused')

    def web_settings(addr, cookie):
        settings = auth_request(addr, '/api/overview', Cookie=cookie)[2]
        assert isinstance(settings, dict)
        return settings['todaySort'], settings['keepDone']

    assert edit('setTodaySort', value='priority')[::2] == (200, {'ok': True}), 'setTodaySort'
    for value, expected in ((17, 17), (120, 120), (2**40, 86400), ('day', 'day')):
        assert edit('setKeepDone', value=value)[::2] == (200, {'ok': True})
        assert web_settings(old, rust_cookie) == web_settings(new, writes['Cookie']) == ('priority', expected)
    assert edit('setTodaySort', value='invalid')[0] == 400
    assert edit('setKeepDone', value=-1)[0] == 400
    assert web_settings(old, rust_cookie) == ('priority', 'day')
    print('PASS: Rust and Go read the same Today sort and completion retention after Go writes and refused inputs')

    attachment = digits.rsplit('=', 1)[1]
    detail = auth_request(old, card, Cookie=rust_cookie)[2]
    assert isinstance(detail, dict) and any(f['id'] == attachment for f in detail['attachments'])
    assert edit('removeAttachment', attachment)[::2] == (200, {'ok': True}), 'removeAttachment'
    for addr, cookie in ((old, rust_cookie), (new, editor)):
        assert auth_request(addr, digits, Cookie=cookie)[0] == 404
    assert (data / 'blobs' / hashlib.sha256(b'0123456789').hexdigest()).read_bytes() == b'0123456789'
    assert edit('undo')[::2] == (200, {'changed': 1})
    for addr, cookie in ((old, rust_cookie), (new, editor)):
        assert auth_request(addr, digits, Cookie=cookie)[::2] == (200, b'0123456789')
    assert auth_request(old, card, Cookie=rust_cookie)[2] == detail
    print('PASS: removing an attachment hides its download in both servers, and undo restores metadata and bytes')

    data_bytes = b'Go streaming upload payload'
    target = '/api/upload?' + urllib.parse.urlencode(dict(task=item, name='Фото/путь\\file.txt'))
    status, _, uploaded = auth_request(new, target, data_bytes, **writes)
    assert status == 200 and isinstance(uploaded, dict), 'stream upload'
    assert uploaded['name'] == 'Фото_путь_file.txt' and uploaded['size'] == len(data_bytes) and uploaded['present']
    uploaded_id = uploaded['id']
    after = auth_request(old, card, Cookie=rust_cookie)[2]
    assert isinstance(after, dict) and uploaded in after['attachments']
    path = f'/api/file?task={item}&id={uploaded_id}'
    assert auth_request(old, path, Cookie=rust_cookie)[::2] == (200, data_bytes)
    assert edit('undo')[::2] == (200, {'changed': 1})
    assert auth_request(old, card, Cookie=rust_cookie)[2] == detail
    assert auth_request(new, target, data_bytes, **{'X-Lists': '1'})[0] == 401
    assert auth_request(new, target, data_bytes, Cookie=editor)[0] == 400
    with closing(sqlite3.connect(data / 'lists.sqlite')) as db:
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES ('max_file_bytes','3')")
        db.commit()
    files_before = set((data / 'blobs').iterdir())
    assert auth_request(new, target, b'abcd', **writes)[0] == 413
    request = urllib.request.Request(f'http://{new}{target}', data=iter([b'ab', b'cd']), headers=writes)
    try:
        with urllib.request.urlopen(request, timeout=3):
            raise AssertionError('chunked upload exceeded the file limit')
    except urllib.error.HTTPError as error:
        with error:
            assert error.code == 413
    with closing(sqlite3.connect(data / 'lists.sqlite')) as db:
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES ('max_task_bytes','1')")
        db.commit()
    assert auth_request(new, target, b'x', **writes)[0] == 413
    assert set((data / 'blobs').iterdir()) == files_before
    assert auth_request(old, card, Cookie=rust_cookie)[2] == detail
    print('PASS: Go streams upload bytes into the shared store, Rust reads them, undo works, and both limit paths leave no staging files')

    target = '/api/import?name=board.csv'
    importer = signed_in(new)
    writes = {'Cookie': importer, 'X-Lists': '1'}
    board = b'{"name":"HTTP import","lists":[{"id":"l1","name":"Do"}],"cards":[{"id":"c1","name":"Imported card","idList":"l1"}],"labels":[],"checklists":[]}'
    report = {'source': 'Trello', 'lists': 1, 'tasks': 1, 'attachments': 0,
              'notes': ['Comments, members, attachments and custom fields are not imported.']}
    actual = auth_request(new, target, board, **writes)[::2]
    assert actual == (200, report), ('HTTP import report', actual)
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict)
    imported, = [lst for lst in overview['lists'] if lst['name'] == 'HTTP import: Do']
    listing = '/api/tasks?scope=list:' + imported['id']
    tasks = auth_request(old, listing, Cookie=rust_cookie)[2]
    assert isinstance(tasks, list)
    assert [task['title'] for task in tasks] == ['Imported card']
    assert auth_request(new, target, board, **{'X-Lists': '1'})[0] == 401
    assert auth_request(new, target, board, Cookie=importer)[0] == 400
    assert auth_request(new, target, b'{broken json', **writes)[0] == 400
    assert auth_request(new, target, b'unknown,csv\n', **writes)[0] == 400
    assert auth_request(new, target, b'', **{**writes, 'Content-Length': str((64 << 20) + 1)})[0] == 413
    assert auth_request(new, target, board, **writes)[::2] == (200, report)
    assert auth_request(old, target, board, **{'Cookie': rust_cookie, 'X-Lists': '1'})[::2] == (200, report)
    assert auth_request(old, listing, Cookie=rust_cookie)[2] == tasks
    assert edit('undo')[::2] == (200, {'changed': 0})
    print('PASS: Go web import detects Trello by content; Rust reads the result, and rejected/repeated requests add no tasks')

    target = '/api/import?' + urllib.parse.urlencode({'name': 'Web/CSV.json'})
    status, _, csv_report = auth_request(new, target, b'TYPE,CONTENT,INDENT\ntask,CSV import,1\n', **writes)
    assert status == 200 and csv_report == {'source': 'Todoist', 'lists': 1, 'tasks': 1, 'attachments': 0,
        'notes': ['Sections, assignees and completed tasks are not part of a Todoist export.']}, csv_report
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict) and any(lst['name'] == 'Web_CSV' for lst in overview['lists'])

    target = '/api/import?name=..'
    before = set(scratch.iterdir())
    lists_before = len(overview['lists'])
    things = Path(__file__).resolve().parents[3] / 'core/tests/data/things.sqlite'
    status, _, things_report = auth_request(new, target, things.read_bytes(), **writes)
    assert status == 200 and isinstance(things_report, dict), things_report
    assert (things_report['source'], things_report['lists'], things_report['tasks']) == ('Things', 3, 26), things_report
    overview = auth_request(old, '/api/overview', Cookie=rust_cookie)[2]
    assert isinstance(overview, dict) and len(overview['lists']) == lists_before + 3
    assert auth_request(new, target, b'PKinvalid backup', **writes)[0] == 400
    assert set(scratch.iterdir()) == before
    print('PASS: Go web import uses the CSV filename only as a label and cleans staged SQLite and invalid ZIP uploads')

    for query in ('', 'list=inbox', 'format=markdown', 'format=markdown&list=inbox', 'format=markdown&list=missing-list'):
        target = '/api/export?' + query
        status, legacy_headers, legacy = auth_request(old, target, Cookie=rust_cookie)
        assert status == 200, (query, status)
        status, candidate_headers, candidate = auth_request(new, target, Cookie=importer)
        assert status == 200, ('HTTP export', query, status)
        for header in ('Content-Type', 'Content-Disposition', 'Cache-Control'):
            assert candidate_headers[header] == legacy_headers[header], (query, header)
        if isinstance(candidate, dict) and isinstance(legacy, dict):
            # The minute can change between the two requests.
            assert candidate.pop('exported')[:10] == legacy.pop('exported')[:10]
        assert candidate == legacy, ('export body', query)
    for server, cookie in ((old, rust_cookie), (new, importer)):
        assert auth_request(server, '/api/export?list=missing-list', Cookie=cookie)[::2] == (404, {'error': 'not found: list missing-list'})
    assert auth_request(new, '/api/export')[0] == 401
    print('PASS: Go and Rust return matching JSON/Markdown exports and download headers, with the same missing-list behavior')

    token_request = json.dumps({'name': ' script ', 'scope': 'read'}).encode()
    status, _, made = auth_request(new, '/api/tokens', token_request, **writes)
    assert status == 200 and isinstance(made, dict), ('create API token', status)
    assert made['scope'] == 'read' and made['name'] == 'script' and made['used'] is None
    secret = made.pop('token')
    assert secret.startswith('lists_') and len(secret) == 70
    token_path = data / 'api-tokens.json'
    saved = token_path.read_bytes()
    assert secret.encode() not in saved and token_path.stat().st_mode & 0o777 == 0o600
    assert json.loads(saved) == {'tokens': [{**made, 'hash': hashlib.sha256(secret.encode()).hexdigest()}]}
    assert auth_request(new, '/api/tokens', Cookie=importer)[::2] == (200, [made])
    assert auth_request(new, '/api/tokens', token_request, Cookie=importer)[0] == 400
    assert auth_request(new, '/api/tokens', token_request, **{'X-Lists': '1'})[0] == 401
    assert auth_request(new, '/api/tokens', b'{"name":"a","scope":"admin"}', **writes)[0] == 400
    assert auth_request(new, '/api/tokens', b'{"name":"a\\nb","scope":"read"}', **writes)[0] == 400
    assert token_path.read_bytes() == saved
    stop_old()
    old, stop_old = serve(rust, password=login_phrase)
    rust_cookie = signed_in(old)
    assert auth_request(old, '/api/tokens', Cookie=rust_cookie)[::2] == (200, [made])
    stop_new()
    new, stop_new = serve(go, password=login_phrase, write=True)
    importer = signed_in(new)
    writes = {'Cookie': importer, 'X-Lists': '1'}
    assert auth_request(new, '/api/tokens', Cookie=importer)[::2] == (200, [made])
    revoke = json.dumps({'id': made['id']}).encode()
    for known in (True, False):
        assert auth_request(new, '/api/tokens/revoke', revoke, **writes)[::2] == (200, {'ok': True, 'known': known})
    assert auth_request(new, '/api/tokens', Cookie=importer)[::2] == (200, [])
    assert json.loads(token_path.read_bytes()) == {'tokens': []}
    print('PASS: Go token management protects the one-time secret, survives restart, is readable in Rust and persists revocation')

    def issue_token(scope):
        params = json.dumps({'name': 'fixture ' + scope, 'scope': scope}).encode()
        status, _, token = auth_request(new, '/api/tokens', params, **writes)
        assert status == 200 and isinstance(token, dict)
        return token['id'], {'Authorization': 'Bearer ' + token['token']}

    reader_id, reader_auth = issue_token('read')
    writer_id, writer_auth = issue_token('write')
    assert auth_request(new, '/api/overview', **reader_auth)[0] == 200, 'Bearer read access'
    op = json.dumps({'op': 'setTitle', 'id': item, 'value': 'Token title'}).encode()
    assert auth_request(new, '/api/call', op, **reader_auth)[::2] == (403, {'error': 'this token may only read'})
    assert auth_request(new, '/api/call', op, **writer_auth)[::2] == (200, {'ok': True})
    assert rust_task()['title'] == 'Token title'
    assert edit('undo')[::2] == (200, {'changed': 0})
    assert auth_request(new, '/api/call', b'{"op":"undo"}', **writer_auth)[::2] == (200, {'changed': 1})
    assert rust_task()['title'] == detail['task']['title']
    for path, payload in (('/api/tokens', None), ('/api/tokens', token_request),
                          ('/api/tokens/revoke', b'{}'), ('/api/logout', b'{}'), ('/api/notifications/subscribe', b'{}')):
        assert auth_request(new, path, payload, **writer_auth)[::2] == (403, {'error': 'this needs a session of the web interface'})
    current = auth_request(new, '/api/tokens', Cookie=importer)[2]
    assert isinstance(current, list) and len(current) == 2 and all(isinstance(t['used'], str) for t in current)
    stop_new()
    stop_old()
    old, stop_old = serve(rust, password=login_phrase)
    assert auth_request(old, '/api/overview', **reader_auth)[0] == 200
    assert auth_request(old, '/api/call', op, **reader_auth)[0] == 403
    rust_cookie = signed_in(old)
    status, _, rust_token = auth_request(old, '/api/tokens', token_request, **{'Cookie': rust_cookie, 'X-Lists': '1'})
    assert status == 200 and isinstance(rust_token, dict)
    stop_old()
    new, stop_new = serve(go, password=login_phrase, write=True)
    importer = signed_in(new)
    writes = {'Cookie': importer, 'X-Lists': '1'}
    assert auth_request(new, '/api/overview', Authorization='Bearer ' + rust_token['token'])[0] == 200
    for _ in range(600):
        assert auth_request(new, '/api/tasks?scope=list:missing-list', **reader_auth)[0] == 404
    status, limited_headers, _ = auth_request(new, '/api/overview', **reader_auth)
    assert status == 429 and 1 <= int(limited_headers['Retry-After']) <= 61
    assert auth_request(new, '/api/overview', **writer_auth)[0] == 200
    for token_id in (reader_id, writer_id, rust_token['id']):
        revoke = json.dumps({'id': token_id}).encode()
        assert auth_request(new, '/api/tokens/revoke', revoke, **writes)[::2] == (200, {'ok': True, 'known': True})
    assert auth_request(new, '/api/overview', **writer_auth)[0] == 401
    for _ in range(4):
        assert auth_request(new, '/api/overview', **writer_auth)[0] == 401
    status, limited_headers, _ = auth_request(new, '/api/overview', **writer_auth)
    assert status == 429 and 1 <= int(limited_headers['Retry-After']) <= 61
    assert auth_request(new, '/api/login', login)[0] == 429
    print('PASS: Go Bearer scopes and undo are isolated, Rust accepts the stored token, and revocation and both rate limits work')

    old, stop_old = serve(rust, password=login_phrase)
    rust_cookie = signed_in(old)
    key_path = '/api/notifications/key'
    expected = auth_request(old, key_path, Cookie=rust_cookie)[::2]
    assert expected[0] == 200
    assert auth_request(new, key_path, Cookie=importer)[::2] == expected, 'Rust-compatible VAPID key'
    assert auth_request(new, key_path)[0] == 401
    stop_old()
    subscribe = '/api/notifications/subscribe'
    initial = 'https://push.example.org/device/initial'
    changed = 'https://push.example.org/device/changed'
    # Public key and test auth bytes from the RFC 8291 fixture used in Rust.
    sub = {'endpoint': initial, 'keys': {'p256dh': 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        'auth': 'BTBZMqHH6r4Tts7J_aSIgg'}, 'zone': 'Europe/Berlin', 'offset': 120}
    encode = lambda value: json.dumps(value).encode()
    assert auth_request(new, subscribe, encode(sub), **writes)[::2] == (200, {'settings': {'leads': [0], 'allDay': '09:00', 'summary': None}})
    assert auth_request(new, subscribe, encode(sub), Cookie=importer)[0] == 400
    assert auth_request(new, subscribe, encode({**sub, 'endpoint': 'http://push.example.org/device'}), **writes)[0] == 400
    assert auth_request(new, subscribe, encode({**sub, 'keys': {'p256dh': 'invalid', 'auth': 'invalid'}}), **writes)[0] == 400
    settings = {'leads': [15, 0, 15], 'allDay': None, 'summary': '08:00'}
    effective = {**settings, 'leads': [0, 15]}
    assert auth_request(new, subscribe, encode({**sub, 'settings': settings}), **writes)[::2] == (200, {'settings': effective})
    moved = {**sub, 'endpoint': changed, 'replaces': initial}
    assert auth_request(new, subscribe, encode(moved), **writes)[::2] == (200, {'settings': effective})
    push_file = data / 'web-push.json'
    assert push_file.stat().st_mode & 0o777 == 0o600
    assert json.loads(push_file.read_bytes()) == {'browsers': [{'endpoint': changed, **sub['keys'], 'zone': 'Europe/Berlin', 'offset': 120, **effective}]}
    stop_new()
    old, stop_old = serve(rust, password=login_phrase)
    rust_cookie = signed_in(old)
    assert auth_request(old, subscribe, encode(moved), **{'Cookie': rust_cookie, 'X-Lists': '1'})[::2] == (200, {'settings': effective})
    stop_old()
    new, stop_new = serve(go, password=login_phrase, write=True)
    importer = signed_in(new)
    writes = {'Cookie': importer, 'X-Lists': '1'}
    assert auth_request(new, subscribe, encode(moved), **writes)[::2] == (200, {'settings': effective})
    assert auth_request(new, key_path, Cookie=importer)[::2] == expected
    for known in (True, False):
        assert auth_request(new, '/api/notifications/unsubscribe', encode({'endpoint': changed}), **writes)[::2] == (200, {'known': known, 'ok': True})
    assert json.loads(push_file.read_bytes()) == {'browsers': []}
    print('PASS: private Web Push subscription state and the VAPID key survive Rust/Go restarts, validate inputs and preserve settings on renewal')

    peer_folder, peer_rust, peer_go = (scratch / name for name in ('peer-vault', 'peer-rust', 'peer-go'))
    for directory in (peer_folder, peer_rust, peer_go):
        directory.mkdir(mode=0o700)
    subprocess.run([go_cli, 'folder-init', peer_folder], check=True, timeout=5)
    peer_old, stop_peer_old = serve(rust, peer_folder, store=peer_rust)
    peer_new, stop_peer_new = serve(go, peer_folder, password=login_phrase, write=True, store=peer_go)
    peer_auth = {'Cookie': signed_in(peer_new), 'X-Lists': '1'}
    peer_call = '/api/call'
    status, _, rust_added = auth_request(peer_old, peer_call, encode({'op': 'quickAdd', 'text': 'Rust worker task'}), **{'X-Lists': '1'})
    assert status == 200 and isinstance(rust_added, dict)
    assert auth_request(peer_old, peer_call, encode({'op': 'sync'}), **{'X-Lists': '1'})[0] == 200

    def wait_peer(address, expected, **auth):
        deadline = time.monotonic() + 7
        while True:
            code, _, tasks = auth_request(address, '/api/tasks?scope=inbox', **auth)
            assert code == 200 and isinstance(tasks, list)
            if expected in {task['id'] for task in tasks}:
                return
            assert time.monotonic() < deadline, ('background sync did not receive', expected, address)
            time.sleep(.1)

    wait_peer(peer_new, rust_added['id'], **peer_auth)
    status, _, go_added = auth_request(peer_new, peer_call, encode({'op': 'quickAdd', 'text': 'Go worker task'}), **peer_auth)
    assert status == 200 and isinstance(go_added, dict)
    wait_peer(peer_old, go_added['id'])
    status, _, overview = auth_request(peer_new, '/api/overview', **peer_auth)
    assert status == 200 and isinstance(overview, dict)
    assert overview['sync']['configured'] and not overview['sync']['pending'] and overview['sync']['lastOk']
    go_task = go_added['id']
    status, _, attached = auth_request(peer_new, f'/api/upload?task={go_task}&name=peer.txt', b'folder worker bytes', **peer_auth)
    assert status == 200 and isinstance(attached, dict)
    file_path = f"/api/file?task={go_task}&id={attached['id']}"
    deadline = time.monotonic() + 7
    while auth_request(peer_old, file_path)[::2] != (200, b'folder worker bytes'):
        assert time.monotonic() < deadline, 'Rust did not download the Go blob'
        time.sleep(.1)

    stop_peer_new()
    stop_peer_old()
    published = {p.name: p.read_bytes() for p in (peer_folder / 'lists' / 'log').glob('*.jsonl')}
    assert published
    peer_new, stop_peer_new = serve(go, peer_folder, password=login_phrase, write=True, store=peer_go)
    peer_auth = {'Cookie': signed_in(peer_new), 'X-Lists': '1'}
    vault = peer_folder / 'lists' / 'vault.json'
    original = vault.read_bytes()

    def replace_vault(value):
        replacement = vault.with_suffix('.tmp')
        replacement.write_bytes(value)
        replacement.replace(vault)

    def wait_go_sync(condition):
        deadline = time.monotonic() + 7
        while True:
            status, _, state = auth_request(peer_new, '/api/overview', **peer_auth)
            assert status == 200 and isinstance(state, dict)
            if condition(state['sync']):
                return
            assert time.monotonic() < deadline, state['sync']
            time.sleep(.1)

    replace_vault(b'{"format":99}')
    wait_go_sync(lambda state: state['lastError'] == 'folder synchronization failed')
    manual = encode({'op': 'sync'})
    assert auth_request(peer_new, peer_call, manual)[0] == 401
    assert auth_request(peer_new, peer_call, manual, Cookie=peer_auth['Cookie'])[0] == 400
    assert auth_request(peer_new, peer_call, manual, **peer_auth)[::2] == (502, {'error': 'folder synchronization failed'}), 'manual sync must report a refused vault'
    replace_vault(original)
    wait_go_sync(lambda state: state['lastError'] is None and state['pending'] == state['attachmentsWaiting'] == 0)
    for _ in range(2):
        assert auth_request(peer_new, peer_call, manual, **peer_auth)[::2] == (200, {'pulled': 0, 'pushed': 0})
    assert auth_request(new, peer_call, manual, **writes)[::2] == (200, {'pulled': 0, 'pushed': 0})
    assert {p.name: p.read_bytes() for p in (peer_folder / 'lists' / 'log').glob('*.jsonl')} == published
    stop_peer_new()
    print('PASS: Go folder worker and authenticated manual sync exchange tasks and blobs with Rust, refuse a bad vault, and recover without replay')
