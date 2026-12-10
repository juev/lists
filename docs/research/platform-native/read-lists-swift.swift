import Foundation

/// A standalone reader for the read-only list projection. It prints one JSON
/// object per line, in the order `Store.lists` returns them, so that the checker
/// can compare it with the Rust core. It is not part of any product target.
@main
struct ReadListsNative {
    static func main() {
        guard CommandLine.arguments.count == 2 else {
            FileHandle.standardError.write(Data("usage: read-lists-swift <lists.sqlite>\n".utf8))
            exit(2)
        }
        do {
            let lists = try NativeStore(file: CommandLine.arguments[1]).lists()
            for list in lists {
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
}
