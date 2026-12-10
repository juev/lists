//! A test-only oracle for the native projections: it builds a disposable store
//! with the pinned Rust rules and prints `Store.lists`, `Store.task`,
//! `Store.subtasks` or `Store.projects` as JSON, or the two shared settings of
//! the list picker as `Store.inbox_hidden` and `Store.default_list_id` read them.
//!
//! ```text
//! cargo run --example lists-probe -- <data folder> fixture
//! cargo run --example lists-probe -- <data folder> lists
//! cargo run --example lists-probe -- <data folder> selection [<last used>...]
//! cargo run --example lists-probe -- <data folder> tasks-fixture
//! cargo run --example lists-probe -- <data folder> task <id>...
//! cargo run --example lists-probe -- <data folder> subtasks <parent-id>
//! cargo run --example lists-probe -- <data folder> projects
//! ```
//!
//! In `selection`, `-` stands for no list used last. `tasks-fixture` builds a
//! disposable store holding the single-task cases and prints their ids as one
//! JSON object. `task` prints one `TaskItem` object per id, in the order asked;
//! `subtasks` and `projects` print their rows in `Store` order. This probe is
//! not part of a product target. The checker in
//! `docs/research/platform-native/check-lists-swift.py` uses a temporary directory only.

use lists_core::{Freq, NewTask, Priority, Repeat, Scope, SortMode, Store, TaskItem};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (dir, command, rest) = match args.as_slice() {
        [dir, command, rest @ ..] => (dir.clone(), command.as_str(), rest.to_vec()),
        _ => {
            return Err(
                "usage: lists-probe <data folder> fixture|tasks-fixture|lists|task|subtasks|projects|selection".into(),
            )
        }
    };
    let store = Store::open(dir.clone())?;
    match command {
        "fixture" => fixture(store.as_ref())?,
        "tasks-fixture" => tasks_fixture(store.as_ref(), &dir)?,
        "task" | "subtasks" | "projects" => {
            let tasks = if command == "projects" {
                if !rest.is_empty() {
                    return Err("usage: lists-probe <data folder> projects".into());
                }
                store.projects()?
            } else if command == "subtasks" {
                let [parent_id] = rest.as_slice() else {
                    return Err("usage: lists-probe <data folder> subtasks <parent-id>".into());
                };
                store.subtasks(parent_id.clone())?
            } else {
                if rest.is_empty() {
                    return Err("usage: lists-probe <data folder> task <id>...".into());
                }
                rest.into_iter()
                    .map(|id| store.task(id))
                    .collect::<lists_core::Result<Vec<_>>>()?
            };
            let mut lines = Vec::new();
            for task in &tasks {
                lines.push(serde_json::to_string(&task_json(task)?)?);
            }
            for line in lines {
                println!("{line}");
            }
        }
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
        "selection" => {
            let hidden = store.inbox_hidden()?;
            let lasts: Vec<Option<&str>> = if rest.is_empty() {
                vec![None]
            } else {
                rest.iter()
                    .map(|raw| if raw.as_str() == "-" { None } else { Some(raw.as_str()) })
                    .collect()
            };
            for last in lasts {
                println!(
                    "{}",
                    serde_json::json!({
                        "inbox_hidden": hidden,
                        "last_used": last,
                        "default_list_id": store.default_list_id(last.map(str::to_string))?,
                    })
                );
            }
        }
        _ => {
            return Err(
                "usage: lists-probe <data folder> fixture|tasks-fixture|lists|task|subtasks|projects|selection".into(),
            )
        }
    }
    Ok(())
}

/// A `TaskItem` with all 23 fields written explicitly: absent optional values
/// are JSON `null`, booleans stay booleans and counts stay numbers. `repeat`
/// is serde's own serialization of the rule, so its omitted optional fields and
/// its always-present `from_done` are the core's shape.
fn task_json(task: &TaskItem) -> serde_json::Result<serde_json::Value> {
    let repeat = match &task.repeat {
        Some(rule) => serde_json::to_value(rule)?,
        None => serde_json::Value::Null,
    };
    Ok(serde_json::json!({
        "id": task.id,
        "list_id": task.list_id,
        "parent_id": task.parent_id,
        "parent_title": task.parent_title,
        "title": task.title,
        "notes": task.notes,
        "start": task.start,
        "due": task.due,
        "priority": task.priority.as_i64(),
        "tags": task.tags,
        "repeat": repeat,
        "remind": task.remind,
        "done": task.done,
        "wont": task.wont,
        "deleted": task.deleted,
        "is_log": task.is_log,
        "is_project": task.is_project,
        "subtasks_total": task.subtasks_total,
        "subtasks_done": task.subtasks_done,
        "attachments": task.attachments,
        "effective_due": task.effective_due,
        "effective_start": task.effective_start,
        "undoable": task.undoable,
    }))
}

fn child(
    store: &Store,
    parent: &str,
    title: &str,
    start: Option<&str>,
    due: Option<&str>,
) -> lists_core::Result<String> {
    Ok(store
        .create_task(NewTask {
            title: title.to_string(),
            parent_id: Some(parent.to_string()),
            start: start.map(str::to_string),
            due: due.map(str::to_string),
            ..NewTask::default()
        })?
        .id)
}

/// The single-task cases: a project with its dates and children whose own
/// start or due differs in both directions (R125), a project with a start but
/// no due whose undated child must stay undated, a soft-deleted task, tasks of
/// a deleted and of a purged parent, an unknown parent, a child whose raw list
/// register differs from its effective list, sorted tags, attachment counts,
/// and a repeat's completion record with and without a live undo.
fn tasks_fixture(store: &Store, dir: &str) -> lists_core::Result<()> {
    use serde_json::json;

    store.set_now_for_tests("2026-12-10T12:00:00");

    let work = store.create_list("Work".to_string())?.id;
    let archive = store.create_list("Archive".to_string())?.id;

    let p = store.create_project("Project P".to_string(), Some(work.clone()))?.id;
    store.set_due(p.clone(), Some("2026-03-10".to_string()))?;
    store.set_start(p.clone(), Some("2026-03-01".to_string()))?;

    let inherit = child(store, &p, "Child inherit", None, None)?;
    let early_start = child(store, &p, "Child early start", Some("2026-02-20"), None)?;
    let late_start = child(store, &p, "Child late start", Some("2026-03-05"), None)?;
    let own_due = child(store, &p, "Child own due", None, Some("2026-04-01"))?;
    let early_due = child(store, &p, "Child early due", None, Some("2026-02-01"))?;

    // A task of the project whose own list register still says Inbox: the read
    // follows the effective tree, not that register.
    let promoted = store
        .create_task(NewTask {
            title: "Promoted from inbox".to_string(),
            ..NewTask::default()
        })?
        .id;
    store.set_task_field_for_tests(&promoted, "parent", json!(p.clone()));

    // A project under a project is not an "immediate effective top-level
    // project": its dates must not reach its child (R125).
    let nested = store
        .create_project("Nested project".to_string(), Some(work.clone()))?
        .id;
    store.set_due(nested.clone(), Some("2026-11-11".to_string()))?;
    store.set_start(nested.clone(), Some("2026-11-01".to_string()))?;
    store.set_task_field_for_tests(&nested, "parent", json!(p.clone()));
    let nested_child = child(store, &nested, "Child of nested project", None, None)?;

    let done_child = child(store, &p, "Child done", None, None)?;
    store.complete_task(done_child.clone())?;
    let wont_child = child(store, &p, "Child wont", None, None)?;
    store.wont_do_task(wont_child.clone())?;
    let purged_child = child(store, &p, "Child purged", None, None)?;
    // Only purged, not deleted; done so both subtask counts need the purged gate.
    store.complete_task(purged_child.clone())?;
    store.set_task_field_for_tests(&purged_child, "purged", json!(true));

    let p2 = store
        .create_project("Project purged".to_string(), Some(archive.clone()))?
        .id;
    store.set_due(p2.clone(), Some("2026-09-09".to_string()))?;
    store.set_start(p2.clone(), Some("2026-09-01".to_string()))?;
    let c0 = child(store, &p2, "Child of purged project", None, None)?;
    store.delete_task(p2.clone())?;
    let purged_count = store.empty_trash()?;
    debug_assert_eq!(purged_count, 1);

    let deleted_child = child(store, &p, "Child deleted", None, None)?;
    store.delete_task(deleted_child.clone())?;

    let ordinary = store
        .create_task(NewTask {
            title: "Ordinary dated parent".to_string(),
            list_id: Some(work.clone()),
            start: Some("2026-05-01".to_string()),
            due: Some("2026-05-10".to_string()),
            ..NewTask::default()
        })?
        .id;
    let ordinary_child = child(store, &ordinary, "Child of ordinary task", None, None)?;

    let sp = store.create_project("Start only".to_string(), Some(work.clone()))?.id;
    store.set_start(sp.clone(), Some("2026-06-01".to_string()))?;
    let scc = child(store, &sp, "Child without dates", None, None)?;
    let scs = child(store, &sp, "Child with start", Some("2026-05-01"), None)?;

    let full = store
        .create_task(NewTask {
            title: "Every field".to_string(),
            list_id: Some(work.clone()),
            notes: "line one\nстрока два".to_string(),
            start: Some("2026-02-02".to_string()),
            due: Some("2026-02-03".to_string()),
            priority: Some(Priority::High),
            ..NewTask::default()
        })?
        .id;
    for tag in ["zeta", "alpha", "Ωmega"] {
        store.add_tag(full.clone(), tag.to_string())?;
    }
    store.set_remind(full.clone(), Some("2026-02-03T09:30".to_string()))?;
    store.set_repeat(
        full.clone(),
        Some(Repeat {
            freq: Freq::Monthly,
            interval: 2,
            weekdays: vec![1, 7],
            monthday: Some(15),
            nth: Some(-1),
            nth_weekday: Some(3),
            from_done: true,
            count: Some(4),
            until: Some("2026-12-31".to_string()),
        }),
    )?;

    let upload = std::path::Path::new(dir).join("upload.txt");
    std::fs::write(&upload, b"attachment")?;
    let mut removed = None;
    for index in 0..3 {
        let attachment = store.add_attachment(
            full.clone(),
            upload.to_string_lossy().into_owned(),
            Some(format!("file-{index}.txt")),
        )?;
        if index == 2 {
            removed = Some(attachment.id);
        }
    }
    if let Some(id) = removed {
        store.remove_attachment(id)?;
    }

    let done = store
        .create_task(NewTask {
            title: "Done task".to_string(),
            list_id: Some(work.clone()),
            ..NewTask::default()
        })?
        .id;
    store.complete_task(done.clone())?;

    let repeat_source = store
        .create_task(NewTask {
            title: "Repeat source".to_string(),
            list_id: Some(work.clone()),
            due: Some("2026-07-01".to_string()),
            ..NewTask::default()
        })?
        .id;
    store.set_repeat(
        repeat_source.clone(),
        Some(Repeat {
            freq: Freq::Weekly,
            interval: 2,
            weekdays: vec![1, 3],
            monthday: None,
            nth: None,
            nth_weekday: None,
            from_done: false,
            count: Some(3),
            until: Some("2026-12-31".to_string()),
        }),
    )?;
    store.complete_task(repeat_source.clone())?;
    let repeat_log = store
        .tasks(Scope::Completed)?
        .into_iter()
        .find(|t| t.is_log && t.title == "Repeat source")
        .map(|t| t.id)
        .ok_or_else(|| lists_core::AppError::invalid("the repeat log is missing"))?;

    let broken_undo_source = store
        .create_task(NewTask {
            title: "Broken undo source".to_string(),
            list_id: Some(work.clone()),
            start: Some("2027-07-30".to_string()),
            due: Some("2027-08-01".to_string()),
            ..NewTask::default()
        })?
        .id;
    store.set_repeat(
        broken_undo_source.clone(),
        Some(Repeat {
            freq: Freq::Daily,
            interval: 3,
            weekdays: Vec::new(),
            monthday: None,
            nth: None,
            nth_weekday: None,
            from_done: false,
            count: None,
            until: None,
        }),
    )?;
    store.complete_task(broken_undo_source.clone())?;
    let broken_undo_log = store
        .tasks(Scope::Completed)?
        .into_iter()
        .find(|t| t.is_log && t.title == "Broken undo source")
        .map(|t| t.id)
        .ok_or_else(|| lists_core::AppError::invalid("the broken-undo log is missing"))?;
    // Keep next_due matched and change only the moved task's non-null start.
    assert!(store.task(broken_undo_log.clone())?.undoable);
    store.set_start(broken_undo_source.clone(), Some("2027-08-03".to_string()))?;

    let trashed = store
        .create_task(NewTask {
            title: "Trashed task".to_string(),
            list_id: Some(work.clone()),
            ..NewTask::default()
        })?
        .id;
    store.delete_task(trashed.clone())?;

    let orphan = store
        .create_task(NewTask {
            title: "Orphan".to_string(),
            list_id: Some(work.clone()),
            ..NewTask::default()
        })?
        .id;
    store.set_task_field_for_tests(&orphan, "parent", json!("ghost-parent"));

    let probe = store
        .create_task(NewTask {
            title: "Repeat probe".to_string(),
            list_id: Some(work.clone()),
            ..NewTask::default()
        })?
        .id;

    let dpp = store
        .create_project("Deleted project".to_string(), Some(work.clone()))?
        .id;
    store.set_due(dpp.clone(), Some("2026-10-10".to_string()))?;
    store.set_start(dpp.clone(), Some("2026-10-01".to_string()))?;
    let dpc = child(store, &dpp, "Child of deleted project", None, None)?;
    store.delete_task(dpp.clone())?;

    println!(
        "{}",
        serde_json::to_string(&json!({
            "work": work,
            "archive": archive,
            "p": p,
            "inherit": inherit,
            "early_start": early_start,
            "late_start": late_start,
            "own_due": own_due,
            "early_due": early_due,
            "promoted": promoted,
            "nested": nested,
            "nested_child": nested_child,
            "done_child": done_child,
            "wont_child": wont_child,
            "deleted_child": deleted_child,
            "purged_child": purged_child,
            "ordinary": ordinary,
            "ordinary_child": ordinary_child,
            "p2": p2,
            "c0": c0,
            "dpp": dpp,
            "dpc": dpc,
            "sp": sp,
            "scc": scc,
            "scs": scs,
            "full": full,
            "done": done,
            "trashed": trashed,
            "orphan": orphan,
            "probe": probe,
            "repeat_source": repeat_source,
            "repeat_log": repeat_log,
            "broken_undo_source": broken_undo_source,
            "broken_undo_log": broken_undo_log,
        }))?
    );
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
