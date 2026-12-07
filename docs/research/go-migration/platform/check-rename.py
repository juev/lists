from pathlib import Path
import sqlite3
import subprocess
import sys

before, after, reader = map(Path, sys.argv[1:])
old, new = 'Квартальный отчёт', 'Квартальный отчёт — native WASM'
with sqlite3.connect((before / 'lists.sqlite').resolve().as_uri() + '?mode=ro', uri=True) as a:
    with sqlite3.connect((after / 'lists.sqlite').resolve().as_uri() + '?mode=ro', uri=True) as b:
        key, = a.execute('SELECT id FROM tasks WHERE title=?', (old,)).fetchone()
        previous, = a.execute('SELECT max(stamp) FROM fields').fetchone()
        value, stamp, dirty = b.execute("SELECT json_extract(value,'$'), stamp, dirty FROM fields WHERE kind='task' AND id=? AND field='title'", (key,)).fetchone()
        assert value == new and stamp > previous and dirty == 1, (value, stamp, dirty)
        assert b.execute('PRAGMA integrity_check').fetchone() == ('ok',)
        assert b.execute('PRAGMA journal_mode').fetchone() == ('wal',)


def projection(folder):
    return subprocess.check_output([reader, folder, 'list'], text=True).splitlines()

original = projection(before)
assert sum(line.endswith('\t' + old) for line in original) == 1
assert sorted(projection(after)) == sorted(line + ' — native WASM' if line.endswith('\t' + old) else line for line in original)
print('PASS: original Rust CLI read exactly one platform Go/WASM rename')
