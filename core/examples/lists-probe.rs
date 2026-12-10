//! A test-only oracle for the native list projection: it builds a disposable
//! store with the pinned Rust rules and prints `Store.lists` as JSON, one
//! object per line, in the order the core returns them.
//!
//! ```text
//! cargo run --example lists-probe -- <data folder> fixture
//! cargo run --example lists-probe -- <data folder> lists
//! ```
//!
//! It is not part of a product target. The checker in
//! `docs/research/platform-native/check-lists-swift.py` points it at a
//! temporary directory only.

use lists_core::{NewTask, Priority, SortMode, Store};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (dir, command) = match args.as_slice() {
        [dir, command] => (dir.clone(), command.as_str()),
        _ => return Err("usage: lists-probe <data folder> fixture|lists".into()),
    };
    let store = Store::open(dir)?;
    match command {
        "fixture" => fixture(store.as_ref())?,
        "lists" => {
            for list in store.lists()? {
                println!(
                    "{}",
                    serde_json::json!({
                        "id": list.id,
                        "name": list.name,
                        "color": list.color,
                        "icon": list.icon,
                        "sort": list.sort.as_str(),
                        "show_done": list.show_done,
                        "default_priority": list.default_priority.as_i64(),
                        "default_due_today": list.default_due_today,
                        "archived": list.archived,
                        "open_count": list.open_count,
                    })
                );
            }
        }
        _ => return Err("usage: lists-probe <data folder> fixture|lists".into()),
    }
    Ok(())
}

/// Every SortMode and Priority, an archived list, a deleted list, empty and set
/// colors, Unicode names, a reordered list, and counts that leave out done,
/// deleted, project and child rows.
fn fixture(store: &Store) -> lists_core::Result<()> {
    let projects = store.create_list("Projects 🚀".to_string())?.id;
    store.set_list_color(projects.clone(), "#ff0000".to_string())?;
    store.set_list_icon(projects.clone(), "star.fill".to_string())?;
    store.set_list_sort(projects.clone(), SortMode::Due)?;
    store.set_list_show_done(projects.clone(), true)?;
    store.set_list_defaults(projects.clone(), Priority::Medium, true)?;

    let personal = store.create_list("Личное".to_string())?.id;
    store.set_list_sort(personal.clone(), SortMode::Title)?;
    store.set_list_defaults(personal.clone(), Priority::High, false)?;
    store.set_list_archived(personal.clone(), true)?;

    let omega = store.create_list("Ωmega".to_string())?.id;
    store.set_list_color(omega.clone(), "#00ff00".to_string())?;
    store.set_list_icon(omega.clone(), "bolt".to_string())?;
    store.set_list_sort(omega.clone(), SortMode::Priority)?;
    store.set_list_defaults(omega, Priority::Low, true)?;

    let zeta = store.create_list("zeta".to_string())?.id;
    store.set_list_icon(zeta.clone(), "flag".to_string())?;
    store.set_list_sort(zeta.clone(), SortMode::Start)?;
    store.set_list_show_done(zeta.clone(), true)?;
    store.move_list(zeta.clone(), None)?;

    let gone = store.create_list("Gone".to_string())?.id;
    store.delete_list(gone)?;

    let parent = store
        .create_task(NewTask {
            title: "A parent".to_string(),
            list_id: Some(projects.clone()),
            ..NewTask::default()
        })?
        .id;
    store.add_subtasks(parent, vec!["Child one".to_string(), "Child two".to_string()])?;

    for (title, list) in [
        ("A open", projects.as_str()),
        ("A done", projects.as_str()),
        ("A deleted", projects.as_str()),
        ("Personal open", personal.as_str()),
        ("Zeta open", zeta.as_str()),
        ("Inbox open", "inbox"),
    ] {
        let task = store
            .create_task(NewTask {
                title: title.to_string(),
                list_id: Some(list.to_string()),
                ..NewTask::default()
            })?
            .id;
        match title {
            "A done" => {
                store.complete_task(task)?;
            }
            "A deleted" => store.delete_task(task)?,
            _ => {}
        }
    }
    store.create_project("A project".to_string(), Some(projects))?;
    Ok(())
}
