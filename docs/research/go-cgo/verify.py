"""Run the same byte-level host contract against disposable Rust data."""
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

rust = Path(sys.argv[1]).resolve()
runner = sys.argv[2:]
assert runner, 'usage: verify.py RUST_EXAMPLES_DIR HOST_COMMAND...'
old = 'Квартальный отчёт'
new = old + ' — Go cgo 🚀'


def projection(folder):
    return sorted(subprocess.check_output([rust / 'lists', folder, 'list'], text=True).splitlines())


def open_db(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + '?mode=rw', uri=True))


def dump(path):
    with open_db(path) as db:
        return list(db.iterdump())


with tempfile.TemporaryDirectory(prefix='lists-cgo-') as temp:
    root = Path(temp)
    before = root / 'before'
    after = root / 'after #?'
    before.mkdir()
    subprocess.run([rust / 'demo', before], check=True, capture_output=True)
    orig = projection(before)
    assert not (before / 'lists.sqlite-wal').exists(), 'Rust fixture has an open WAL'
    assert sum(row.endswith('\t' + old) for row in orig) == 1
    shutil.copytree(before, after)
    path = after / 'lists.sqlite'
    with open_db(path) as db:
        (task,), = db.execute('SELECT id FROM tasks WHERE title=?', (old,))
        previous, = db.execute('SELECT max(stamp) FROM fields').fetchone()

    def call(database, title, status, reason=''):
        result = subprocess.run([*runner, database, task, title], capture_output=True, text=True)
        assert result.returncode == status, (result.returncode, status, result.stdout, result.stderr)
        assert reason in result.stdout + result.stderr, (reason, result.stdout, result.stderr)

    missing = root / 'missing.sqlite'
    call(missing, new, 1, 'unable to open database file')
    assert not missing.exists(), 'an absent database was created'
    baseline = dump(path)
    call(path, ' \t ', 1, 'invalid title')
    assert dump(path) == baseline, 'blank input changed rows'
    with open_db(path) as db, db:
        db.execute("UPDATE meta SET value='999' WHERE key='schema_version'")
    unsupported = dump(path)
    call(path, new, 1, 'unsupported Lists database schema')
    assert dump(path) == unsupported, 'unknown schema was changed'
    with open_db(path) as db, db:
        db.execute("UPDATE meta SET value='2' WHERE key='schema_version'")
        db.execute('CREATE TRIGGER reject_title BEFORE UPDATE OF title ON tasks '
                   "BEGIN SELECT RAISE(ABORT, 'projection blocked'); END")
    blocked = dump(path)
    call(path, new, 1, 'projection blocked')
    assert dump(path) == blocked, 'projection failure changed rows'
    with open_db(path) as db, db:
        db.execute('DROP TRIGGER reject_title')
    assert dump(path) == baseline
    call(path, '  ' + new + '  ', 0)
    with open_db(path) as db:
        value, stamp, dirty = db.execute("SELECT json_extract(value,'$'), stamp, dirty FROM fields "
                                         "WHERE kind='task' AND id=? AND field='title'", (task,)).fetchone()
        assert value == new and stamp > previous and dirty == 1, (value, stamp, dirty)
        assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)
        assert db.execute('PRAGMA journal_mode').fetchone() == ('wal',)
    expected = sorted(row + ' — Go cgo 🚀' if row.endswith('\t' + old) else row for row in orig)
    assert projection(after) == expected, 'Rust CLI read back more or less than one rename'
    print('PASS: native Go rename, dirty stamp, WAL, rollback and original Rust readback')
