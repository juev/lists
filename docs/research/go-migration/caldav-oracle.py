#!/usr/bin/env python3
"""Run CalDAV checks against a disposable loopback Radicale."""
import base64
from contextlib import contextmanager
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import urllib.error
import urllib.request


def loopback_address():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return f'127.0.0.1:{sock.getsockname()[1]}'


def check_web(root, url, user, password):
    data = root / 'go-web-data'
    data.mkdir(mode=0o700)
    binary = root / 'go-web'
    subprocess.run(['go', 'build', '-o', binary, './web/src'], check=True, timeout=120,
                   env={**os.environ, 'CGO_ENABLED': '0'})
    web_password = secrets.token_hex(24)

    @contextmanager
    def serve(remote_password):
        addr = loopback_address()
        env = dict(TZ='UTC', TMPDIR=str(root), LISTS_WEB_LISTEN=addr, LISTS_GO_PREVIEW_DATA=str(data),
                   LISTS_GO_PREVIEW_WRITE='1', LISTS_WEB_PASSWORD=web_password, LISTS_SYNC='caldav',
                   LISTS_SYNC_URL=url, LISTS_SYNC_USER=user, LISTS_SYNC_PASSWORD=remote_password)
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                             urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

        def request(path, payload=None, status=200):
            body = json.dumps(payload).encode() if isinstance(payload, dict) else payload
            req = urllib.request.Request(f'http://{addr}{path}', body,
                                         headers={'X-Lists': '1', 'Content-Type': 'application/json'})
            try:
                reply = client.open(req, timeout=5)
            except urllib.error.HTTPError as error:
                reply = error
            with reply:
                assert reply.code == status, (path, reply.code, status)
                return reply.read()

        with subprocess.Popen([binary], env=env) as process:
            try:
                deadline = time.monotonic() + 8
                while True:
                    if process.poll() is not None:
                        raise RuntimeError('Go CalDAV preview exited before readiness')
                    try:
                        request('/healthz')
                        break
                    except (urllib.error.URLError, TimeoutError):
                        if time.monotonic() >= deadline:
                            raise RuntimeError('Go CalDAV preview did not become ready') from None
                        time.sleep(.05)
                request('/api/login', dict(password=web_password))
                yield request
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=5)

    wrong_password = secrets.token_hex(24)
    with serve(wrong_password) as request:
        failed = request('/api/call', dict(op='sync'), status=502)
        assert b'CalDAV synchronization failed' in failed and url.encode() not in failed and wrong_password.encode() not in failed
        assert json.loads(request('/api/overview'))['sync']['lastError'] == 'CalDAV synchronization failed'
    with serve(password) as request:
        deadline = time.monotonic() + 8
        while True:
            sync = json.loads(request('/api/overview'))['sync']
            if sync['configured'] and sync['lastOk'] and sync['lastError'] is None:
                break
            assert time.monotonic() < deadline, 'initial background CalDAV pass did not recover'
            time.sleep(.05)
        assert sync['attachmentsWaiting'] == 0
        tasks = json.loads(request('/api/tasks?scope=inbox'))
        assert 'Rust CalDAV fixture' in {task['title'] for task in tasks}
        added = json.loads(request('/api/call', dict(op='quickAdd', text='Go web CalDAV fixture', scope='inbox')))
        request(f"/api/upload?task={added['id']}&name=go-web.txt", b'Go web CalDAV attachment bytes')
        assert json.loads(request('/api/call', dict(op='sync')))['pushed'] > 0
        assert json.loads(request('/api/call', dict(op='sync')))['pushed'] == 0
    print('PASS: Go CalDAV web worker recovered; manual sync pushed a task and attachment, then was idle')


radicale = Path(sys.argv[1]).resolve(strict=True)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
rust_test = ['cargo', 'test', '--locked', '--manifest-path', 'core/Cargo.toml', '--test', 'caldav']
go_web = sys.argv[2:] == ['--go-web']
cases = ('real_server_round_trip', 'real_server_calendar_kept_for_a_deleted_list')
if sys.argv[2:] == ['--go-discovery']:
    cases = ('TestDiscoverRadicale',)
elif sys.argv[2:] == ['--go-pull'] or go_web:
    cases = ('seed_go_round_trip_fixture',)
elif sys.argv[2:]:
    raise SystemExit('usage: caldav-oracle.py path/to/radicale [--go-discovery | --go-pull | --go-web]')
for case in cases:
    with TemporaryDirectory(prefix='lists-caldav-') as scratch:
        root = Path(scratch)
        addr = loopback_address()
        user, password = 'fixture', secrets.token_hex(24)
        users = root / 'users'
        users.write_text(f'{user}:{password}\n', encoding='utf-8')
        users.chmod(0o600)
        config = root / 'config'
        config.write_text(f'''[server]
hosts = {addr}
[auth]
type = htpasswd
htpasswd_filename = {users}
htpasswd_encryption = plain
[storage]
filesystem_folder = {root / 'collections'}
[logging]
level = warning
''', encoding='utf-8')
        url = f'http://{addr}/'
        authorization = base64.b64encode(f'{user}:{password}'.encode()).decode()
        probe = urllib.request.Request(url + user + '/', method='PROPFIND', headers={
            'Authorization': 'Basic ' + authorization, 'Depth': '0'})
        log = root / 'server.log'
        with log.open('wb') as output:
            server = subprocess.Popen([radicale, '--config', config], stdout=output, stderr=output)
            try:
                deadline = time.monotonic() + 8
                while True:
                    if server.poll() is not None:
                        raise RuntimeError('Radicale exited before becoming ready')
                    try:
                        with opener.open(probe, timeout=.5) as response:
                            if response.status != 207:
                                raise RuntimeError(f'Unexpected CalDAV status: {response.status}')
                            break
                    except urllib.error.HTTPError:
                        raise
                    except (urllib.error.URLError, TimeoutError):
                        if time.monotonic() >= deadline:
                            raise RuntimeError('Radicale did not become ready') from None
                        time.sleep(.1)
                test_env = {**os.environ, 'LISTS_CALDAV_USER': user, 'LISTS_CALDAV_PASSWORD': password}
                if case == 'TestDiscoverRadicale':
                    command = ['go', 'test', '-count=1', '-v', './core/internal/caldav', '-run', '^TestDiscoverRadicale$']
                    test_env.update(LISTS_CALDAV_FIXTURE_URL=url, CGO_ENABLED='0')
                else:
                    command = [*rust_test, case, '--', '--ignored', '--exact']
                    test_env['LISTS_CALDAV_URL'] = url
                subprocess.run(command, env=test_env, check=True, timeout=120)
                if go_web:
                    check_web(root, url, user, password)
                    subprocess.run([*rust_test, 'read_go_web_caldav_fixture', '--', '--ignored', '--exact'],
                                   env=test_env, check=True, timeout=120)
                elif case == 'seed_go_round_trip_fixture':
                    test_env.update(LISTS_CALDAV_FIXTURE_URL=url, CGO_ENABLED='0')
                    subprocess.run(['go', 'test', '-count=1', '-v', './core/internal/store',
                                    '-run', '^Test(MaterializeRustCalDAVFromRadicale|ExchangeCalDAVFromRadicale)$'],
                                   env=test_env, check=True, timeout=120)
                    subprocess.run([*rust_test, 'read_go_round_trip_fixture', '--', '--ignored', '--exact'],
                                   env=test_env, check=True, timeout=120)
            except (RuntimeError, urllib.error.HTTPError, subprocess.SubprocessError):
                print(log.read_text(encoding='utf-8', errors='replace')[-3000:], file=sys.stderr)
                raise
            finally:
                if server.poll() is None:
                    server.terminate()
                    try:
                        server.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait()
