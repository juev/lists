# Lists v0.4.0 derived rebuild fixture

`lists.sqlite` is the synthetic `legacy-2-4` database from the legacy-store baseline
recorded in `docs/research/platform-native/checkpoints.md`. It was seeded through
Lists v0.4.0 `Store`, not by changing version numbers in a newer SQLite file.
The annotated tag object `2d597d1cee11e322d0f1bb682d0a01ee72343662` peels to
commit `1e881713bd21c03c8b4022ec50cea91309d8612a`. The packaged file was
independently verified byte-for-byte against the original pre-migration `legacy-2-4`
database; both match the recorded SHA-256
`633577d69bdcd9a14a4dbdd92614f59d0ace5a5fb4a1ead15e6485041bb85132`.
The seed below matches the original `core/examples/gate_seed.rs` byte-for-byte.
No WAL frames are needed. The release-generated IDs and stamps are not deterministic.
Tests verify this exact packaged copy, SQLite integrity, `2/4`, and seed row counts
before adding synthetic controls in per-test disposable directories. The Rust
comparison requires `LISTS_RUST_READER` in hosted CI; it is skipped without the
reader only in non-Actions development runs.

To regenerate a logically equivalent fixture on a hosted runner, extract
`git archive 1e881713bd21c03c8b4022ec50cea91309d8612a core rust-toolchain.toml`
into a fresh directory. Put the following seed in `core/examples/gate_seed.rs`
and run `cargo run --locked --manifest-path core/Cargo.toml --example gate_seed -- <empty-data-dir>`
from that extraction. Check version rows and integrity before publishing a new copy.

```rust
//! Seeds a v0.4.0 store (schema 2, derived 4): already under the title-only rule.
use lists_core::{NewTask, Priority, Store};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::args().nth(1).expect("data folder");
    let store = Store::open(dir)?;

    let plain = store.create_task(NewTask {
        title: "Plain task kept".into(),
        notes: "plain notes".into(),
        due: Some("2026-12-20".into()),
        priority: Some(Priority::High),
        tags: vec!["plain".into()],
        ..NewTask::default()
    })?;

    let project = store.create_task(NewTask {
        title: "Legacy project".into(),
        ..NewTask::default()
    })?;
    store.set_project(project.id.clone(), true)?;
    let child = store.create_task(NewTask {
        title: "Project child kept".into(),
        parent_id: Some(project.id.clone()),
        notes: "project child notes".into(),
        due: Some("2026-12-21".into()),
        priority: Some(Priority::Medium),
        tags: vec!["pchild".into()],
        ..NewTask::default()
    })?;

    let parent = store.create_task(NewTask {
        title: "Legacy parent".into(),
        ..NewTask::default()
    })?;
    let sub = store.create_task(NewTask {
        title: "Legacy subtask title only".into(),
        parent_id: Some(parent.id.clone()),
        ..NewTask::default()
    })?;

    println!("plain={}", plain.id);
    println!("project={}", project.id);
    println!("project_child={}", child.id);
    println!("parent={}", parent.id);
    println!("subtask={}", sub.id);
    Ok(())
}
```
