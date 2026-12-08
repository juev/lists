#!/usr/bin/env python3
"""Run CalDAV checks against a disposable loopback Radicale."""
import base64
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

radicale = Path(sys.argv[1]).resolve(strict=True)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
rust_test = ['cargo', 'test', '--locked', '--manifest-path', 'core/Cargo.toml', '--test', 'caldav']
cases = ('real_server_round_trip', 'real_server_calendar_kept_for_a_deleted_list')
if sys.argv[2:] == ['--go-discovery']:
    cases = ('TestDiscoverRadicale',)
elif sys.argv[2:] == ['--go-pull']:
    cases = ('seed_go_round_trip_fixture',)
elif sys.argv[2:]:
    raise SystemExit('usage: caldav-oracle.py path/to/radicale [--go-discovery | --go-pull]')
for case in cases:
    with TemporaryDirectory(prefix='lists-caldav-') as scratch:
        root = Path(scratch)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            addr = f'127.0.0.1:{sock.getsockname()[1]}'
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
                if case == 'seed_go_round_trip_fixture':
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
