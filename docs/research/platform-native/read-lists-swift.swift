import Foundation
import SQLite3

/// A standalone reader for the read-only list and task projections, subtasks,
/// projects and the list picker's two shared settings. It prints one JSON
/// object per result, in order, for comparison with the Rust core. It is not
/// part of any product target.
@main
struct ReadListsNative {
    static func main() {
        let arguments = CommandLine.arguments
        guard arguments.count >= 2 else { usage() }
        do {
            let store = NativeStore(file: arguments[1])
            if arguments.count >= 3 {
                if arguments[2] == "open-mode" {
                    try openMode(store)
                    return
                }
                if ["task", "subtasks", "projects"].contains(arguments[2]) {
                    let tasks: [NativeStore.TaskItem]
                    switch arguments[2] {
                    case "projects":
                        guard arguments.count == 3 else { usage() }
                        tasks = try store.projects()
                    case "subtasks":
                        guard arguments.count == 4 else { usage() }
                        tasks = try store.subtasks(parentID: arguments[3])
                    default:
                        guard arguments.count >= 4 else { usage() }
                        tasks = try arguments[3...].map { try store.task(id: $0) }
                    }
                    var lines: [String] = []
                    for task in tasks {
                        let data = try JSONSerialization.data(withJSONObject: taskJSON(task), options: [.sortedKeys])
                        lines.append(String(decoding: data, as: UTF8.self))
                    }
                    // Printed only after every asked row was read: a refusal
                    // must not leave a partial projection on stdout.
                    for line in lines { print(line) }
                    return
                }
                guard arguments[2] == "selection" else { usage() }
                // `-` stands for no list used last, as in the Rust oracle.
                let lasts: [String?] = arguments.count > 3
                    ? arguments[3...].map { $0 == "-" ? nil : $0 }
                    : [nil]
                let hidden = try store.inboxHidden()
                for used in lasts {
                    let lastUsed: Any
                    if let used { lastUsed = used } else { lastUsed = NSNull() }
                    let defaultListId = try store.defaultListId(lastUsed: used)
                    let row: [String: Any] = [
                        "inbox_hidden": hidden,
                        "last_used": lastUsed,
                        "default_list_id": defaultListId
                    ]
                    let data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
                    print(String(decoding: data, as: UTF8.self))
                }
                return
            }
            for list in try store.lists() {
                let row: [String: Any] = [
                    "id": list.id,
                    "name": list.name,
                    "color": list.color,
                    "icon": list.icon,
                    "sort": list.sort.rawValue,
                    "show_done": list.showDone,
                    "default_priority": list.defaultPriority.rawValue,
                    "default_due_today": list.defaultDueToday,
                    "archived": list.archived,
                    "open_count": Int(list.openCount)
                ]
                let data = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
                print(String(decoding: data, as: UTF8.self))
            }
        } catch {
            FileHandle.standardError.write(Data("error: \(error)\n".utf8))
            exit(1)
        }
    }

    /// The 23 fields of `TaskItem` with explicit nulls, so the checker sees the
    /// same JSON types the core's `Store.task` returns.
    private static func taskJSON(_ task: NativeStore.TaskItem) -> [String: Any] {
        var row: [String: Any] = [
            "id": task.id,
            "list_id": task.listId,
            "parent_id": jsonValue(task.parentId),
            "parent_title": jsonValue(task.parentTitle),
            "title": task.title,
            "notes": task.notes,
            "start": jsonValue(task.start),
            "due": jsonValue(task.due),
            "priority": task.priority.rawValue,
            "tags": task.tags,
            "remind": jsonValue(task.remind),
            "done": jsonValue(task.done),
            "wont": task.wont,
            "deleted": task.deleted,
            "is_log": task.isLog,
            "is_project": task.isProject,
            "subtasks_total": Int(task.subtasksTotal),
            "subtasks_done": Int(task.subtasksDone),
            "attachments": Int(task.attachments),
            "effective_due": jsonValue(task.effectiveDue),
            "effective_start": jsonValue(task.effectiveStart),
            "undoable": task.undoable
        ]
        if let rule = task.repeatRule {
            row["repeat"] = repeatJSON(rule)
        } else {
            row["repeat"] = NSNull()
        }
        return row
    }

    /// serde's own shape: absent optional fields are omitted, an empty weekday
    /// list is omitted, and `from_done` is always written.
    private static func repeatJSON(_ rule: NativeStore.Repeat) -> [String: Any] {
        var row: [String: Any] = [
            "freq": rule.freq.rawValue,
            "interval": Int(rule.interval),
            "from_done": rule.fromDone
        ]
        if !rule.weekdays.isEmpty { row["weekdays"] = rule.weekdays.map { Int($0) } }
        if let monthday = rule.monthday { row["monthday"] = Int(monthday) }
        if let nth = rule.nth { row["nth"] = Int(nth) }
        if let nthWeekday = rule.nthWeekday { row["nth_weekday"] = Int(nthWeekday) }
        if let count = rule.count { row["count"] = Int(count) }
        if let until = rule.until { row["until"] = until }
        return row
    }

    private static func jsonValue(_ value: String?) -> Any {
        if let value { return value }
        return NSNull()
    }

    /// Test-only: prints the mode of the connection the reads use, and of a
    /// plain READWRITE connection to the same writable file as a control. The
    /// checker requires `read:read-only` and `control:read-write`; a silent
    /// switch of the read wrapper to READWRITE would flip the first line.
    private static func openMode(_ store: NativeStore) throws {
        print(try store.readOnlyConnection() ? "read:read-only" : "read:read-write")
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(store.file, &handle, SQLITE_OPEN_READWRITE, nil)
        guard status == SQLITE_OK, let db = handle else {
            throw NSError(domain: "read-lists-swift", code: Int(status), userInfo: nil)
        }
        defer { sqlite3_close(db) }
        print(sqlite3_db_readonly(db, "main") == 1 ? "control:read-only" : "control:read-write")
    }

    private static func usage() -> Never {
        FileHandle.standardError.write(Data("usage: read-lists-swift <lists.sqlite> [lists | task <id>... | subtasks <parent-id> | projects | selection [-|id ...] | open-mode]\n".utf8))
        exit(2)
    }
}
