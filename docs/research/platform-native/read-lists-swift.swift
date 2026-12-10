import Foundation
import SQLite3

/// A standalone reader for the read-only list projection and the two shared
/// settings of the list picker. It prints one JSON object per line, in the order
/// `Store.lists` returns them, or one line per `last used` the checker asks for,
/// so that it can be compared with the Rust core. It is not part of any product
/// target.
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
        FileHandle.standardError.write(Data("usage: read-lists-swift <lists.sqlite> [lists | selection [-|id ...] | open-mode]\n".utf8))
        exit(2)
    }
}
