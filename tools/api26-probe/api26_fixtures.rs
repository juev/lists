//! Writes the synthetic fixtures of the API 26 storage probe.
//!
//! `cargo run --example api26_fixtures -- <out dir>`
//!
//! Every case starts from a store written by this crate, so the schema, the clock
//! format and the row shape are the Rust store's own; no SQL file is checked in and
//! no binary is committed. This file is a probe template, not a `core/examples` member:
//! the workflow copies it to `core/examples/api26_fixtures.rs` for one `cargo run` and
//! removes it again, so an ordinary checkout never compiles it.
//! `tools/api26-probe/scripts/make-manifest.py` copies the result into the probe APK's
//! assets and records the facts the probe is checked against.
//!
//! The output directory must be absent: this writer creates a fresh tree and never
//! deletes or reuses an existing one. Intermediate stores live in one unique temporary
//! directory outside the output, so the published tree holds exactly A-D.
//!
//! - A: the store after a clean close, which checkpointed the WAL: main file only.
//! - B: A's main file plus the committed, uncheckpointed WAL of one more task; the
//!   writer's `-shm` is not copied, which is the form a killed process leaves.
//! - C: A's rows converted to a rollback journal, the legacy form.
//! - D: exact B bytes; the probe restricts the directory at run time.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use lists_core::Store;
use rusqlite::Connection;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out = PathBuf::from(
        std::env::args()
            .nth(1)
            .ok_or("usage: api26_fixtures <out dir>")?,
    );
    if out.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("refusing to reuse existing output {}", out.display()),
        )
        .into());
    }
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let work = std::env::temp_dir().join(format!(
        "api26-fixtures-work-{}-{}",
        std::process::id(),
        unique
    ));
    if work.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("temporary work directory already exists: {}", work.display()),
        )
        .into());
    }
    fs::create_dir_all(&work)?;
    let result = write_fixtures(&out, &work);
    let _ = fs::remove_dir_all(&work);
    result
}

fn write_fixtures(out: &Path, work: &Path) -> Result<(), Box<dyn std::error::Error>> {
    // A: a clean close checkpoints the WAL, so only the main file is published.
    let a = work.join("a");
    let store = Store::open(a.to_string_lossy().into_owned())?;
    let task = store.quick_add("Alpha task".to_owned(), None, false, None)?;
    drop(store);
    // A close checkpoints, but say so explicitly: the published A must carry the task in
    // its main file, with no sidecar.
    {
        let conn = Connection::open(a.join("lists.sqlite"))?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
    }
    publish(out, "A", &a, &["lists.sqlite"])?;

    // B: write one more task and copy main plus WAL while the writer is still open,
    // before the connection closes and checkpoints.
    let b = work.join("b");
    fs::create_dir_all(&b)?;
    fs::copy(a.join("lists.sqlite"), b.join("lists.sqlite"))?;
    let store = Store::open(b.to_string_lossy().into_owned())?;
    store.quick_add("Wal only".to_owned(), None, false, None)?;
    publish(out, "B", &b, &["lists.sqlite", "lists.sqlite-wal"])?;
    std::mem::forget(store);

    // C: the same rows in a rollback journal, as an earlier version wrote them.
    let c = work.join("c");
    fs::create_dir_all(&c)?;
    fs::copy(a.join("lists.sqlite"), c.join("lists.sqlite"))?;
    {
        let conn = Connection::open(c.join("lists.sqlite"))?;
        conn.pragma_update(None, "journal_mode", "DELETE")?;
    }
    publish(out, "C", &c, &["lists.sqlite"])?;

    // D: byte-identical to the published B, so the only difference is the mode the
    // probe applies to the directory.
    let names = ["lists.sqlite", "lists.sqlite-wal"];
    fs::create_dir_all(out.join("D"))?;
    for name in names {
        fs::copy(out.join("B").join(name), out.join("D").join(name))?;
    }

    println!("task={} fixtures={}", task.id, out.display());
    Ok(())
}

fn publish(out: &Path, case: &str, from: &Path, names: &[&str]) -> io::Result<()> {
    let dir = out.join(case);
    fs::create_dir_all(&dir)?;
    for name in names {
        fs::copy(from.join(name), dir.join(name))?;
    }
    Ok(())
}
