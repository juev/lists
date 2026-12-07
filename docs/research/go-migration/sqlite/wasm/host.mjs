import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WASI } from 'node:wasi';

const [guest, dir, mode] = process.argv.slice(2);
assert(guest && dir && ['direct', 'bridge'].includes(mode),
  'usage: node host.mjs <guest.wasm> <disposable fixture directory> <direct|bridge>');
const wasi = new WASI({ version: 'preview1', preopens: { '/fixture': dir } });
const db = new DatabaseSync(join(dir, 'lists.sqlite'), { allowExtension: false, allowBareNamedParameters: false });
try {
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  const { instance } = await WebAssembly.instantiate(await readFile(guest), {
    ...wasi.getImportObject(),
    lists: {
      count_report() {
        return db.prepare('SELECT count(*) AS n FROM tasks WHERE title=?').get('Квартальный отчёт').n;
      },
      set_probe(value) {
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('probe:wasm-host', String(value));
        return 0;
      },
    },
  });
  wasi.initialize(instance);
  assert.equal(instance.exports.readSQLiteHeader(), 1, 'guest did not read the SQLite file');
  if (mode === 'direct') {
    assert.equal(instance.exports.guestWAL(), 3850, 'expected SQLITE_IOERR_LOCK from direct guest SQLite');
    console.log('PASS: direct SQLite refuses WAL with SQLITE_IOERR_LOCK');
  } else {
    assert.equal(instance.exports.guestWAL, undefined, 'bridge build must omit guest SQLite');
  }
  assert.equal(instance.exports.hostRoundTrip(), 1, 'guest could not read and write via the host');
  assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get('probe:wasm-host').value, '42');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  console.log('PASS: WASI file read; host-backed read/write preserves integrity');
} finally {
  db.close();
}
