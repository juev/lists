import contextlib
import http.client
import json
import subprocess
import sys
import tempfile
import urllib.parse

values = (None, '', 3, '2024-02-29', '2023-02-29', '2024-02-29T09:05',
          '2024-02-29T9:05', '2024-02-29T09:5', '2024-2-9T9:5',
          '2024-02-29T09:05Z', '2024-02-29T09:05:00', '2024-02-29T24:00',
          ' 2024-02-29T09:05', '2024-02-29T09:05 ', '0000-02-29',
          '-001-02-28', '2024-02-29T 9:05', '2024-02-29t09:05', '+2024-02-29T 9:05',
          ' +2024-02-29T09:05', '2024-02-29T\v9:05', '2024-02-29T\f9:05',
          '0001-2- 01', '00001-2-1', '-9999-01-01T0:0', '2024-02-29T09:05\n')


def request(conn, method, path, data=None, cookie=None):
    headers = {'X-Lists': '1'}
    if cookie:
        headers['Cookie'] = cookie
    conn.request(method, path, None if data is None else json.dumps(data), headers)
    response = conn.getresponse()
    return response.status, response.headers, json.loads(response.read())


@contextlib.contextmanager
def server(binary, cli, password=None):
    with tempfile.TemporaryDirectory() as d:
        ident = subprocess.check_output([cli, d, 'add', 'Moment fixture'], text=True, timeout=5).strip()
        env = {'LISTS_WEB_LISTEN': '127.0.0.1:0', 'LISTS_WEB_DATA': d, 'LISTS_SYNC': 'off'}
        if password:
            env['LISTS_WEB_PASSWORD'] = password
        with subprocess.Popen([binary], env=env, stdout=subprocess.PIPE, text=True) as p:
            try:
                assert p.stdout is not None
                host = p.stdout.readline().strip().removeprefix('lists-web: http://')
                assert host.startswith('127.0.0.1:'), host
                conn = http.client.HTTPConnection(host, timeout=3)
                try:
                    cookie = None
                    if password:
                        status, headers, _ = request(conn, 'POST', '/api/login', {'password': password})
                        assert status == 200
                        cookie = headers['Set-Cookie'].split(';', 1)[0]
                    yield conn, ident, cookie
                finally:
                    conn.close()
            finally:
                p.terminate()
                p.wait(timeout=5)


def edit(server_tuple, field, op, value):
    conn, ident, cookie = server_tuple
    status, _, _ = request(conn, 'POST', '/api/call', {'op': op, 'id': ident, 'value': value}, cookie)
    assert status in (200, 400), status
    detail_status, _, result = request(conn, 'GET', '/api/task?' + urllib.parse.urlencode({'id': ident}), cookie=cookie)
    assert detail_status == 200, detail_status
    return status, result['task'][field]


rust, go, cli = sys.argv[1:]
with server(rust, cli) as oracle, server(go, cli, 'fixture-only') as native:
    count = 0
    for field in ('start', 'due', 'remind'):
        op = 'set' + field.capitalize()
        for value in values:
            want = edit(oracle, field, op, value)
            got = edit(native, field, op, value)
            assert got == want, (field, value, got, want)
            count += 1
    assert count == len(values) * 3
    print(f'{count} HTTP edit/readback pairs agree across {len(values)} inputs and 3 fields')
