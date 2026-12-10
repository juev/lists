import http.client
import json
import subprocess
import sys
import tempfile
from pathlib import Path

rust, candidate = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
with tempfile.TemporaryDirectory() as d:
    env = {'LISTS_WEB_LISTEN': '127.0.0.1:0', 'LISTS_WEB_DATA': d, 'LISTS_SYNC': 'off'}
    p = subprocess.Popen([rust], env=env, stdout=subprocess.PIPE, text=True)
    try:
        host = p.stdout.readline().strip().removeprefix('lists-web: http://')
        conn = http.client.HTTPConnection(host, timeout=3)

        def run(method, path, data=None):
            conn.request(method, path, json.dumps(data) if data is not None else None, {'X-Lists': '1'})
            r = conn.getresponse()
            body = r.read()
            assert r.status == 200, (method, path, r.status, body)
            return json.loads(body)

        lid = run('POST', '/api/call', {'op': 'createList', 'name': 'Collation'})['id']
        for title in ('Жук', 'бета', 'Alpha', 'Бета', 'Ёж', 'apple', 'é', 'e\u0301', 'K', 'K', '𞤀', '𞤢', '𑼀', '😀', '🫩', '«a»', 'æ', 'Æ', 'ß', 'ss', '㌀', '𰻞', '𠮷', 'あ', 'ア'):
            run('POST', '/api/call', {'op': 'quickAdd', 'scope': f'list:{lid}', 'text': title})
        route = '/api/tasks?scope=list:' + lid
        manual = [r['title'] for r in run('GET', route)]
        run('POST', '/api/call', {'op': 'setListSort', 'id': lid, 'value': 'title'})
        oracle = [r['title'] for r in run('GET', route)]
        got = json.loads(subprocess.check_output([candidate], input=json.dumps(manual), text=True, timeout=5))
        assert sorted(manual) == sorted(oracle) == sorted(got)
        print(f'compared {len(manual)} titles; identical order: {oracle == got}')
        if oracle != got:
            print('Rust:', oracle)
            print('Go x/text:', got)
        conn.close()
    finally:
        p.terminate()
        p.wait(timeout=5)
