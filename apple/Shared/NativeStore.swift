import Foundation
import SQLite3

struct NativeStore {
    let file: String

    func rename(id: String, title: String, now: UInt64) throws {
        let scalars = title.unicodeScalars
        guard !id.isEmpty, id.utf8.count <= 200,
              let first = scalars.firstIndex(where: { !$0.properties.isWhitespace }),
              let last = scalars.lastIndex(where: { !$0.properties.isWhitespace }) else {
            throw Failure("invalid task id or title")
        }
        let title = String(scalars[first...last])
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(file, &handle, SQLITE_OPEN_READWRITE, nil)
        defer { sqlite3_close(handle) }
        guard status == SQLITE_OK, let db = handle else { throw Self.failure(handle) }
        guard sqlite3_busy_timeout(db, 5000) == SQLITE_OK else { throw Self.failure(db) }
        try Self.execute(db, "BEGIN IMMEDIATE")
        do {
            let clockData = try Self.statement(db, """
                SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
                       coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
                       coalesce((SELECT value FROM meta WHERE key='device'), ''),
                       coalesce((SELECT max(stamp) FROM fields), '')
                """) { row in
                guard sqlite3_step(row) == SQLITE_ROW else { throw Self.failure(db) }
                return (0..<4).map { index -> String in
                    guard let text = sqlite3_column_text(row, Int32(index)) else { return "" }
                    let bytes = UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(row, Int32(index))))
                    return String(bytes: bytes, encoding: .utf8) ?? ""
                }
            }
            let (schema, derived, device, last) = (clockData[0], clockData[1], clockData[2], clockData[3])
            guard schema == "2", derived == "5" else { throw Failure("unsupported data schema") }
            guard LogicalClock.valid("000000000000-0000-" + device), last.isEmpty || LogicalClock.valid(last) else {
                throw Failure("invalid stored clock")
            }
            var clock = LogicalClock(device: device, last: last)
            let stamp = clock.tick(now)
            guard LogicalClock.valid(stamp) else { throw Failure("clock exceeds the stamp range") }
            try Self.execute(db, """
                INSERT INTO fields(kind,id,field,value,stamp,dirty) VALUES('task',?,'title',json_quote(?),?,1)
                ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1
                """, [id, title, stamp])
            try Self.execute(db, "UPDATE tasks SET title=? WHERE id=? AND purged=0", [title, id])
            guard sqlite3_changes(db) == 1 else { throw Failure("task not found") }
            try Self.execute(db, "COMMIT")
        } catch {
            _ = sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
            throw error
        }
    }

    /// A list as the core's `Store.lists` shows it: the same fields, in the same
    /// meaning, and the same count of open tasks.
    struct TaskList: Equatable {
        let id: String
        let name: String
        /// `#RRGGBB`, empty for the platform default.
        let color: String
        /// Platform-neutral icon name, empty for the default.
        let icon: String
        let sort: SortMode
        let showDone: Bool
        let defaultPriority: Priority
        let defaultDueToday: Bool
        let archived: Bool
        /// `u32` in the core; a count that does not fit is a refusal, not a wrap.
        let openCount: UInt32
    }

    /// How the tasks of a list are ordered (`SortMode` in the core). An unknown
    /// stored value reads as manual, as it does there.
    enum SortMode: String {
        case manual
        case due
        case priority
        case title
        case start

        static func parse(_ value: String) -> SortMode {
            SortMode(rawValue: value) ?? .manual
        }
    }

    /// The default priority of a new task in a list (`Priority` in the core). Any
    /// other number reads as none, as it does there.
    enum Priority: Int {
        case none = 0
        case low = 1
        case medium = 2
        case high = 3

        static func parse(_ value: Int64) -> Priority {
            switch value {
            case 1: return .low
            case 2: return .medium
            case 3: return .high
            default: return .none
            }
        }
    }

    /// The read-only projection of `Store.lists` (`core/src/store.rs`): Inbox
    /// first, then the user's lists in their stored order, archived lists
    /// included and deleted ones excluded. The database is opened read-only and
    /// a schema this build cannot read is refused before any row is taken.
    /// The schema check and every row are read in one transaction, so both see
    /// the same snapshot; any malformed value fails the whole read.
    func lists() throws -> [TaskList] {
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(file, &handle, SQLITE_OPEN_READONLY, nil)
        defer { sqlite3_close(handle) }
        guard status == SQLITE_OK, let db = handle else { throw Self.failure(handle) }
        guard sqlite3_busy_timeout(db, 5000) == SQLITE_OK else { throw Self.failure(db) }
        try Self.execute(db, "BEGIN")
        do {
            try Self.checkReadableSchema(db)
            let lists = try Self.statement(db, Self.listsQuery) { statement -> [TaskList] in
                var lists: [TaskList] = []
                while true {
                    switch sqlite3_step(statement) {
                    case SQLITE_ROW:
                        let id = try Self.text(statement, 0)
                        let name = try Self.text(statement, 1)
                        let color = try Self.text(statement, 2)
                        let icon = try Self.text(statement, 3)
                        let sort = SortMode.parse(try Self.text(statement, 4))
                        let showDone = try Self.boolean(statement, 5)
                        let defaultPriority = Priority.parse(try Self.integer(statement, 6))
                        let defaultDueToday = try Self.boolean(statement, 7)
                        let archived = try Self.boolean(statement, 8)
                        let count = try Self.integer(statement, 9)
                        guard let openCount = UInt32(exactly: count) else {
                            throw Failure("open count out of range")
                        }
                        lists.append(TaskList(
                            id: id,
                            name: name,
                            color: color,
                            icon: icon,
                            sort: sort,
                            showDone: showDone,
                            defaultPriority: defaultPriority,
                            defaultDueToday: defaultDueToday,
                            archived: archived,
                            openCount: openCount
                        ))
                    case SQLITE_DONE:
                        return lists
                    default:
                        throw Self.failure(db)
                    }
                }
            }
            try Self.execute(db, "COMMIT")
            return lists
        } catch {
            _ = sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
            throw error
        }
    }

    /// The columns and the order of `Store.lists`, including the count of open
    /// tasks in the list of `LIST_COLUMNS`.
    private static let listsQuery = """
        SELECT l.id, l.name, l.color, l.icon, l.sort, l.show_done, l.default_priority, l.default_due, l.archived,
               (SELECT count(*) FROM tasks t WHERE t.eff_list = l.id AND t.eff_parent IS NULL AND t.done IS NULL
                   AND t.eff_deleted = 0 AND t.log_of IS NULL AND t.project = 0)
        FROM lists l WHERE l.deleted = 0 ORDER BY l.id != 'inbox', l.pos, l.id
        """

    /// The same readable schema check the mutator makes: both versions as the
    /// native reader expects them, or a refusal that leaves the file alone.
    private static func checkReadableSchema(_ db: OpaquePointer) throws {
        try statement(db, """
            SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
                   coalesce((SELECT value FROM meta WHERE key='derived_version'), '')
            """) { row in
            guard sqlite3_step(row) == SQLITE_ROW else { throw failure(db) }
            guard (try text(row, 0)) == "2", (try text(row, 1)) == "5" else {
                throw Failure("unsupported data schema")
            }
        }
    }

    /// A text column as UTF-8, with the storage class and decoding `Row::get`
    /// requires: SQLite may hand out an integer as text, but a core column is
    /// TEXT and invalid UTF-8 is an error, never an empty string.
    private static func text(_ statement: OpaquePointer, _ index: Int32) throws -> String {
        guard sqlite3_column_type(statement, index) == SQLITE_TEXT else {
            throw Failure("invalid text column")
        }
        let count = Int(sqlite3_column_bytes(statement, index))
        if count == 0 { return "" }
        guard let value = sqlite3_column_text(statement, index) else {
            throw Failure("invalid text column")
        }
        let bytes = UnsafeBufferPointer(start: value, count: count)
        guard let text = String(bytes: bytes, encoding: .utf8) else {
            throw Failure("invalid UTF-8 text column")
        }
        return text
    }

    /// An integer column with the storage class `Row::get::<i64>` requires:
    /// SQLite would coerce text or a real, but the core would fail instead.
    private static func integer(_ statement: OpaquePointer, _ index: Int32) throws -> Int64 {
        guard sqlite3_column_type(statement, index) == SQLITE_INTEGER else {
            throw Failure("invalid integer column")
        }
        return sqlite3_column_int64(statement, index)
    }

    /// A bool as rusqlite reads it: the INTEGER storage class, any non-zero
    /// value true.
    private static func boolean(_ statement: OpaquePointer, _ index: Int32) throws -> Bool {
        try integer(statement, index) != 0
    }

    private static func execute(_ db: OpaquePointer, _ sql: String, _ values: [String] = []) throws {
        try statement(db, sql) { statement in
            for (index, value) in values.enumerated() {
                guard let count = Int32(exactly: value.utf8.count) else { throw Failure("SQLite value too large") }
                let status = value.withCString { text in
                    sqlite3_bind_text(statement, Int32(index + 1), text, count, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
                }
                guard status == SQLITE_OK else { throw failure(db) }
            }
            guard sqlite3_step(statement) == SQLITE_DONE else { throw failure(db) }
        }
    }

    private static func statement<T>(_ db: OpaquePointer, _ sql: String, _ body: (OpaquePointer) throws -> T) throws -> T {
        var handle: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &handle, nil) == SQLITE_OK, let statement = handle else { throw failure(db) }
        defer { sqlite3_finalize(statement) }
        return try body(statement)
    }

    private static func failure(_ db: OpaquePointer?) -> Failure {
        Failure(String(cString: sqlite3_errmsg(db)))
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }
}
