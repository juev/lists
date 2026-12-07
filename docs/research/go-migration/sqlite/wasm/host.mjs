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
  const original = 'Квартальный отчёт';
  const renamed = 'Квартальный отчёт — WASM';
  const row = db.prepare('SELECT id FROM tasks WHERE title=?').get(original);
  assert(row, 'missing Rust demo task');
  const readRegister = db.prepare("SELECT value, stamp, dirty FROM fields WHERE kind='task' AND id=? AND field='title'");
  const readTitle = db.prepare('SELECT title FROM tasks WHERE id=?');
  const maxStamp = db.prepare('SELECT max(stamp) AS stamp FROM fields');
  const device = db.prepare("SELECT value FROM meta WHERE key='device'").get().value;
  const stampPattern = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  assert.match(device, /^[0-9a-f]{12}$/);
  const bytes = (offset, length) => new Uint8Array(instance.exports.memory.buffer, offset, length);
  const decode = new TextDecoder('utf-8', { fatal: true });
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
      read_clock(devicePtr, lastPtr) {
        const { stamp } = maxStamp.get();
        if (!stampPattern.test(stamp)) return 0;
        bytes(devicePtr, 12).set(Buffer.from(device));
        bytes(lastPtr, 30).set(Buffer.from(stamp));
        return 1;
      },
      set_title(titlePtr, titleLen, stampPtr, stampLen) {
        if (stampLen !== 30 || titleLen < 1 || titleLen > 256) return 0;
        const title = decode.decode(bytes(titlePtr, titleLen));
        const stamp = decode.decode(bytes(stampPtr, stampLen));
        if (!stampPattern.test(stamp) || !stamp.endsWith(`-${device}`)) return 0;
        const register = db.prepare(`UPDATE fields SET value=?, stamp=?, dirty=1
          WHERE kind='task' AND id=? AND field='title' AND stamp < ?`);
        if (register.run(JSON.stringify(title), stamp, row.id, stamp).changes !== 1) return 0;
        // shortcut: a title-only projection for this fixture, use the full materializer when porting task writes.
        return db.prepare('UPDATE tasks SET title=? WHERE id=?').run(title, row.id).changes === 1 ? 1 : 0;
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
  function rename(blank) {
    db.exec('BEGIN IMMEDIATE');
    let commit = false;
    try {
      commit = instance.exports.renameReport(blank ? 1 : 0) === 1;
      return commit;
    } finally {
      db.exec(commit ? 'COMMIT' : 'ROLLBACK');
    }
  }
  const before = readRegister.get(row.id);
  const maxBefore = maxStamp.get().stamp;
  assert.equal(rename(true), false, 'empty title was accepted');
  db.exec(`CREATE TEMP TRIGGER reject_title BEFORE UPDATE OF title ON tasks
    BEGIN SELECT RAISE(IGNORE); END`);
  assert.equal(rename(false), false, 'a failed projection update was accepted');
  db.exec('DROP TRIGGER reject_title');
  assert.deepEqual(readRegister.get(row.id), before);
  assert.equal(readTitle.get(row.id).title, original);
  assert.equal(rename(false), true, 'guest could not rename the task');
  const after = readRegister.get(row.id);
  assert.equal(JSON.parse(after.value), renamed);
  assert.equal(after.dirty, 1);
  assert(after.stamp > maxBefore, 'stamp did not advance past the stored maximum');
  assert.equal(readTitle.get(row.id).title, renamed);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  console.log('PASS: WASI file read; host-backed task rename updates the sync register and projection');
} finally {
  db.close();
}
