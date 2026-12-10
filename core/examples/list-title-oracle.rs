//! Research-only R165 oracle for docs/research/platform-native/collation/swift.

use lists_core::{Scope, SortMode, Store};
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let rows: Vec<(String, String)> = serde_json::from_reader(std::io::stdin().lock())?;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path().to_str().ok_or("non-UTF-8 temp path")?.to_owned())?;
    store.set_now_for_tests("2026-12-10T12:00:00");
    let list = store.create_list("Synthetic title collation".into())?.id;
    let scope = Scope::List { id: list.clone() };
    for (rank, (id, title)) in rows.iter().enumerate() {
        // Seed the registers without UUID generation or title preprocessing.
        store.set_task_field_for_tests(id, "title", json!(title));
        store.set_task_field_for_tests(id, "pos", json!(format!("{rank:06}A")));
        store.set_task_field_for_tests(id, "list", json!(list));
    }
    let read = || -> lists_core::Result<Vec<(String, String)>> {
        let tasks = store.tasks(scope.clone())?;
        Ok(tasks.into_iter().map(|t| (t.id, t.title)).collect())
    };
    store.set_list_sort(list.clone(), SortMode::Manual)?;
    let manual = read()?;
    store.set_list_sort(list, SortMode::Title)?;
    println!("{}", serde_json::to_string(&[manual, read()?])?);
    Ok(())
}
