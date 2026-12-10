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
        try read { db in
            try Self.statement(db, Self.listsQuery) { statement -> [TaskList] in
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
        }
    }

    /// One task as the core's `Store.task` shows it: the same 23 fields, in the
    /// same meaning, with the effective parent and list but the raw `deleted`
    /// flag (the trash is not an effective deletion).
    struct TaskItem: Equatable {
        let id: String
        let listId: String
        let parentId: String?
        let parentTitle: String?
        let title: String
        let notes: String
        let start: String?
        let due: String?
        let priority: Priority
        let tags: [String]
        let repeatRule: Repeat?
        let remind: String?
        let done: String?
        let wont: Bool
        let deleted: Bool
        let isLog: Bool
        let isProject: Bool
        let subtasksTotal: UInt32
        let subtasksDone: UInt32
        let attachments: UInt32
        let effectiveDue: String?
        let effectiveStart: String?
        let undoable: Bool
    }

    /// The frequency of a `Repeat` (`Freq` in the core).
    enum Freq: String {
        case daily
        case weekly
        case monthly
        case yearly
    }

    /// A recurrence rule (`Repeat` in the core). A stored value is read with
    /// serde's rules: `freq` and `interval` are required, the other fields take
    /// the core's defaults, and a value that does not parse is no rule at all.
    struct Repeat: Equatable {
        let freq: Freq
        let interval: UInt32
        let weekdays: [UInt32]
        let monthday: UInt32?
        let nth: Int32?
        let nthWeekday: UInt32?
        let fromDone: Bool
        let count: UInt32?
        let until: String?
    }

    /// The read-only projection of `Store.task` (`core/src/store.rs`): the
    /// columns and expressions of `TASK_COLUMNS` in their order, with the same
    /// strict storage classes. A row that is missing or purged is a refusal, as
    /// `get_task` makes it; any malformed value fails the whole read.
    func task(id: String) throws -> TaskItem {
        try read { db in
            let sql = Self.taskProjection + " WHERE t.id = ?1 AND t.purged = 0"
            return try Self.statement(db, sql, [id]) { row -> TaskItem in
                switch sqlite3_step(row) {
                case SQLITE_ROW: return try Self.taskRow(row)
                case SQLITE_DONE:
                    throw Failure("task not found")
                default:
                    throw Self.failure(db)
                }
            }
        }
    }

    /// `Store.subtasks`: non-deleted, non-purged rows of this effective parent,
    /// in position and id order. The parent itself need not be present.
    func subtasks(parentID: String) throws -> [TaskItem] {
        try queryTasks(
            "WHERE t.eff_parent = ?1 AND t.deleted = 0 AND t.purged = 0 ORDER BY t.pos, t.id",
            [parentID]
        )
    }

    /// `Store.projects`: open, live top-level projects in effective list order.
    /// A missing list is not archived; its position sorts as NULL after Inbox.
    func projects() throws -> [TaskItem] {
        try queryTasks("""
            WHERE t.eff_deleted = 0 AND t.log_of IS NULL
              AND t.eff_list NOT IN (SELECT id FROM lists WHERE archived = 1)
              AND t.project = 1 AND t.done IS NULL AND t.eff_parent IS NULL
            ORDER BY t.eff_list != 'inbox', (SELECT pos FROM lists WHERE id = t.eff_list), t.eff_list, t.pos, t.id
            """)
    }

    private func queryTasks(_ tail: String, _ values: [String] = []) throws -> [TaskItem] {
        try read { db in
            try Self.statement(db, Self.taskProjection + " " + tail, values) { row -> [TaskItem] in
                var tasks: [TaskItem] = []
                while true {
                    switch sqlite3_step(row) {
                    case SQLITE_ROW: tasks.append(try Self.taskRow(row))
                    case SQLITE_DONE: return tasks
                    default: throw Self.failure(db)
                    }
                }
            }
        }
    }

    private static func taskRow(_ row: OpaquePointer) throws -> TaskItem {
        let repeatRule = try Self.optionalText(row, 9).flatMap(Self.repeatRule)
        let tags = try Self.optionalText(row, 18).map { $0.components(separatedBy: "\u{1f}") } ?? []
        let priority = Priority.parse(try Self.integer(row, 8))
        guard let subtasksTotal = UInt32(exactly: try Self.integer(row, 15)),
              let subtasksDone = UInt32(exactly: try Self.integer(row, 16)),
              let attachments = UInt32(exactly: try Self.integer(row, 17)) else {
            throw Failure("task count out of range")
        }
        return TaskItem(
            id: try Self.text(row, 0),
            listId: try Self.text(row, 1),
            parentId: try Self.optionalText(row, 2),
            parentTitle: try Self.optionalText(row, 3),
            title: try Self.text(row, 4),
            notes: try Self.text(row, 5),
            start: try Self.optionalText(row, 6),
            due: try Self.optionalText(row, 7),
            priority: priority,
            tags: tags,
            repeatRule: repeatRule,
            remind: try Self.optionalText(row, 10),
            done: try Self.optionalText(row, 11),
            wont: try Self.boolean(row, 19),
            deleted: try Self.boolean(row, 12),
            isLog: try Self.boolean(row, 13),
            isProject: try Self.boolean(row, 14),
            subtasksTotal: subtasksTotal,
            subtasksDone: subtasksDone,
            attachments: attachments,
            effectiveDue: try Self.optionalText(row, 20),
            effectiveStart: try Self.optionalText(row, 21),
            undoable: try Self.boolean(row, 22)
        )
    }

    /// R121: Inbox is hidden; one setting for all devices. A value that is not
    /// the JSON literal `true` reads as shown, as the core reads it.
    func inboxHidden() throws -> Bool {
        try read { db in
            Self.isTrue(try Self.setting(db, "inbox_hidden"))
        }
    }

    /// R40, R121: the list a task goes to when neither the text nor the view
    /// names one; `lastUsed` is the list this device used last. Inbox is not a
    /// candidate while it is hidden, and an archived or deleted list never is.
    func defaultListId(lastUsed: String?) throws -> String {
        try read { db in
            let hidden = Self.isTrue(try Self.setting(db, "inbox_hidden"))
            let choice = Self.newTaskList(try Self.setting(db, "new_task_list"))
            let wanted: String? = choice == "last" ? lastUsed : .some(choice)
            if let wanted, try Self.listFits(db, wanted, hidden: hidden) {
                return wanted
            }
            if !hidden { return "inbox" }
            return (try Self.firstList(db)) ?? "inbox"
        }
    }

    /// Test-only: whether the connection `read` opened for the reads above is
    /// `SQLITE_OPEN_READONLY`. `sqlite3_db_readonly` answers 1 for that mode and
    /// 0 for a read-write connection to the same writable file, so the checker
    /// can tell the two open modes apart without writing.
    func readOnlyConnection() throws -> Bool {
        try read { db in sqlite3_db_readonly(db, "main") == 1 }
    }

    /// A read-only snapshot: the schema and every value come from one
    /// transaction on a read-only connection, so both see the same state, and a
    /// malformed value fails the whole read. The file is never written.
    private func read<T>(_ body: (OpaquePointer) throws -> T) throws -> T {
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(file, &handle, SQLITE_OPEN_READONLY, nil)
        defer { sqlite3_close(handle) }
        guard status == SQLITE_OK, let db = handle else { throw Self.failure(handle) }
        guard sqlite3_busy_timeout(db, 5000) == SQLITE_OK else { throw Self.failure(db) }
        try Self.execute(db, "BEGIN")
        do {
            try Self.checkReadableSchema(db)
            let value = try body(db)
            try Self.execute(db, "COMMIT")
            return value
        } catch {
            _ = sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
            throw error
        }
    }

    /// One field of the shared settings as stored: its JSON text, or none when
    /// the register is not there. A value that is not UTF-8 TEXT is a refusal,
    /// as `Row::get` makes it.
    private static func setting(_ db: OpaquePointer, _ field: String) throws -> String? {
        try statement(
            db,
            "SELECT value FROM fields WHERE kind = 'settings' AND id = 'app' AND field = ?1",
            [field]
        ) { row -> String? in
            switch sqlite3_step(row) {
            case SQLITE_ROW: return try text(row, 0)
            case SQLITE_DONE: return nil
            default: throw failure(db)
            }
        }
    }

    /// `Value::as_bool`: only the JSON literal `true` is true, so `1` and
    /// `"true"` read as false.
    private static func isTrue(_ raw: String?) -> Bool {
        raw?.trimmingCharacters(in: CharacterSet(charactersIn: " \t\n\r")) == "true"
    }

    /// R40: `Value::as_str` with the core's rule: absent, not a string or an
    /// empty string means Inbox.
    ///
    /// The core parses a UTF-8 `str` with `serde_json::from_str::<Value>`; it
    /// never guesses UTF-16/32 from the leading bytes. `JSONSerialization`
    /// does, so a TEXT value holding UTF-16 bytes would read as a string here
    /// while the core reads malformed JSON. This keeps the boundary exact: the
    /// bytes are UTF-8, one JSON string is decoded with its escapes (`\u0000`
    /// included), and anything else is no string at all.
    private static func newTaskList(_ raw: String?) -> String {
        guard let raw, let choice = jsonString(raw), !choice.isEmpty else { return "inbox" }
        return choice
    }

    /// The string value of JSON text, as `serde_json::from_str::<Value>` reads
    /// it: only UTF-8 input, JSON whitespace around one value, one string. A
    /// UTF-16/32 payload is not valid UTF-8 JSON here, and a raw byte below
    /// U+0020 is malformed; an escaped one (for example `\u0000`) is a valid
    /// string character. Lone surrogate escapes are malformed, as there.
    private static func jsonString(_ raw: String) -> String? {
        let bytes = Array(raw.utf8)
        var index = 0
        func skipWhitespace() {
            while index < bytes.count {
                switch bytes[index] {
                case 0x20, 0x09, 0x0A, 0x0D: index += 1
                default: return
                }
            }
        }
        func hexDigit(_ byte: UInt8) -> UInt32? {
            switch byte {
            case 0x30...0x39: return UInt32(byte - 0x30)
            case 0x41...0x46: return UInt32(byte - 0x41) + 10
            case 0x61...0x66: return UInt32(byte - 0x61) + 10
            default: return nil
            }
        }
        func hex4(_ at: inout Int) -> UInt32? {
            guard at + 4 <= bytes.count else { return nil }
            var value: UInt32 = 0
            for offset in 0..<4 {
                guard let digit = hexDigit(bytes[at + offset]) else { return nil }
                value = (value << 4) | digit
            }
            at += 4
            return value
        }
        func appendScalar(_ value: UInt32, to out: inout [UInt8]) -> Bool {
            if value > 0x10FFFF || (0xD800...0xDFFF).contains(value) { return false }
            if value <= 0x7F {
                out.append(UInt8(value))
            } else if value <= 0x7FF {
                out.append(UInt8(0xC0 | (value >> 6)))
                out.append(UInt8(0x80 | (value & 0x3F)))
            } else if value <= 0xFFFF {
                out.append(UInt8(0xE0 | (value >> 12)))
                out.append(UInt8(0x80 | ((value >> 6) & 0x3F)))
                out.append(UInt8(0x80 | (value & 0x3F)))
            } else {
                out.append(UInt8(0xF0 | (value >> 18)))
                out.append(UInt8(0x80 | ((value >> 12) & 0x3F)))
                out.append(UInt8(0x80 | ((value >> 6) & 0x3F)))
                out.append(UInt8(0x80 | (value & 0x3F)))
            }
            return true
        }

        skipWhitespace()
        guard index < bytes.count, bytes[index] == 0x22 else { return nil }
        index += 1
        var out: [UInt8] = []
        while index < bytes.count {
            let byte = bytes[index]
            if byte == 0x22 {
                index += 1
                skipWhitespace()
                guard index == bytes.count else { return nil }
                // Keep the UTF-8 decoder for the parser's already validated bytes.
                // swiftlint:disable:next optional_data_string_conversion
                return String(decoding: out, as: UTF8.self)
            }
            if byte == 0x5C {
                index += 1
                guard index < bytes.count else { return nil }
                let escape = bytes[index]
                index += 1
                switch escape {
                case 0x22, 0x5C, 0x2F: out.append(escape)
                case 0x62: out.append(0x08)
                case 0x66: out.append(0x0C)
                case 0x6E: out.append(0x0A)
                case 0x72: out.append(0x0D)
                case 0x74: out.append(0x09)
                case 0x75:
                    guard let first = hex4(&index) else { return nil }
                    var value = first
                    if (0xD800...0xDBFF).contains(first) {
                        guard index + 1 < bytes.count, bytes[index] == 0x5C, bytes[index + 1] == 0x75 else {
                            return nil
                        }
                        index += 2
                        guard let second = hex4(&index), (0xDC00...0xDFFF).contains(second) else {
                            return nil
                        }
                        value = 0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)
                    } else if (0xDC00...0xDFFF).contains(first) {
                        return nil
                    }
                    guard appendScalar(value, to: &out) else { return nil }
                default: return nil
                }
                continue
            }
            if byte < 0x20 { return nil }
            out.append(byte)
            index += 1
        }
        return nil
    }

    /// Whether a list can take a task: Inbox only while it is shown, any other
    /// list only while it is live and not archived.
    private static func listFits(_ db: OpaquePointer, _ id: String, hidden: Bool) throws -> Bool {
        if id == "inbox" { return !hidden }
        return try statement(
            db,
            "SELECT 1 FROM lists WHERE id = ?1 AND deleted = 0 AND archived = 0",
            [id]
        ) { row -> Bool in
            switch sqlite3_step(row) {
            case SQLITE_ROW: return true
            case SQLITE_DONE: return false
            default: throw failure(db)
            }
        }
    }

    /// The first of the user's lists that is not archived, in their order.
    private static func firstList(_ db: OpaquePointer) throws -> String? {
        try statement(
            db,
            "SELECT id FROM lists WHERE deleted = 0 AND archived = 0 AND id != 'inbox' ORDER BY pos, id LIMIT 1"
        ) { row -> String? in
            switch sqlite3_step(row) {
            case SQLITE_ROW: return try text(row, 0)
            case SQLITE_DONE: return nil
            default: throw failure(db)
            }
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

    /// `TASK_COLUMNS` (core/src/store.rs), including effective project dates
    /// and `undoable`.
    private static let taskProjection = """
        SELECT
        t.id, t.eff_list, t.eff_parent,
        (SELECT p.title FROM tasks p WHERE p.id = t.eff_parent),
        t.title, t.notes, t.start, t.due, t.priority, t.repeat, t.remind, t.done, t.deleted,
        t.log_of IS NOT NULL,
        t.project,
        (SELECT count(*) FROM tasks c WHERE c.eff_parent = t.id AND c.deleted = 0 AND c.purged = 0 AND c.wont = 0),
        (SELECT count(*) FROM tasks c WHERE c.eff_parent = t.id AND c.deleted = 0 AND c.purged = 0 AND c.wont = 0 AND c.done IS NOT NULL),
        (SELECT count(*) FROM attachments a WHERE a.task_id = t.id AND a.deleted = 0),
        (SELECT group_concat(tag, char(31)) FROM (SELECT tag FROM task_tags WHERE task_id = t.id ORDER BY tag)),
        t.wont,
        coalesce(t.due, (SELECT p.due FROM tasks p WHERE p.id = t.eff_parent AND p.project = 1 AND p.eff_parent IS NULL)),
        (CASE WHEN t.start IS NULL AND coalesce(t.due, (SELECT p.due FROM tasks p WHERE p.id = t.eff_parent AND p.project = 1 AND p.eff_parent IS NULL)) IS NULL
            THEN NULL ELSE max(coalesce(t.start, (SELECT p.start FROM tasks p WHERE p.id = t.eff_parent AND p.project = 1 AND p.eff_parent IS NULL)),
                coalesce((SELECT p.start FROM tasks p WHERE p.id = t.eff_parent AND p.project = 1 AND p.eff_parent IS NULL), t.start)) END),
        CASE WHEN t.log_of IS NULL OR t.done IS NULL THEN 0 ELSE EXISTS (
          SELECT 1 FROM fields f, tasks o
          WHERE f.kind = 'task' AND f.id = t.id AND f.field = 'undo' AND o.id = t.log_of AND o.purged = 0 AND o.done IS NULL
            AND CASE WHEN json_valid(f.value) AND json_type(f.value) = 'object'
                THEN o.due IS json_extract(f.value, '$.next_due') AND o.start IS json_extract(f.value, '$.next_start')
                ELSE 0 END) END
        FROM tasks t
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

    /// A nullable TEXT column with the same storage class and decoding rule as
    /// `text`: NULL is absent, anything but TEXT is an error.
    private static func optionalText(_ statement: OpaquePointer, _ index: Int32) throws -> String? {
        if sqlite3_column_type(statement, index) == SQLITE_NULL { return nil }
        return try text(statement, index)
    }

    /// `serde_json::from_str::<Repeat>` accepts a map or a positional sequence.
    /// Invalid rule text is no rule, not a failure to read the task.
    private static func repeatRule(_ raw: String) -> Repeat? {
        var parser = RepeatParser(raw)
        return parser.parse()
    }

    // Declaration order is the wire order of serde's positional struct.
    private enum RepeatField: String, CaseIterable {
        case freq, interval, weekdays, monthday, nth
        case nthWeekday = "nth_weekday"
        case fromDone = "from_done"
        case count, until
    }

    private struct RepeatParser {
        private let bytes: [UInt8]
        private var index = 0
        private var freq: Freq?
        private var interval: UInt32?
        private var weekdays: [UInt32] = []
        private var monthday: UInt32?
        private var nth: Int32?
        private var nthWeekday: UInt32?
        private var fromDone = false
        private var count: UInt32?
        private var until: String?

        init(_ text: String) {
            bytes = Array(text.utf8)
        }

        mutating func parse() -> Repeat? {
            let parsed = take(0x7B) ? readMap() : readSequence()
            guard parsed, let freq, let interval, token() == nil else { return nil }
            return Repeat(
                freq: freq, interval: interval, weekdays: weekdays, monthday: monthday,
                nth: nth, nthWeekday: nthWeekday, fromDone: fromDone, count: count, until: until
            )
        }

        private mutating func readMap() -> Bool {
            var seen = Set<RepeatField>()
            if take(0x7D) { return true }
            repeat {
                guard let key = readString(), take(0x3A) else { return false }
                if let field = RepeatField(rawValue: key) {
                    guard seen.insert(field).inserted, read(field) else { return false }
                } else if !skipValue() {
                    return false
                }
            } while take(0x2C)
            return take(0x7D)
        }

        private mutating func readSequence() -> Bool {
            guard take(0x5B) else { return false }
            for field in RepeatField.allCases {
                guard read(field) else { return false }
                if take(0x5D) { return true }
                guard take(0x2C) else { return false }
            }
            return false
        }

        private mutating func read(_ field: RepeatField) -> Bool {
            switch field {
            case .freq:
                freq = readFrequency()
                return freq != nil
            case .interval:
                interval = readInteger()
                return interval != nil
            case .weekdays:
                guard take(0x5B) else { return false }
                if take(0x5D) { return true }
                repeat {
                    guard let day: UInt32 = readInteger() else { return false }
                    weekdays.append(day)
                } while take(0x2C)
                return take(0x5D)
            case .monthday:
                if literal("null") { return true }
                monthday = readInteger()
                return monthday != nil
            case .nth:
                if literal("null") { return true }
                nth = readInteger()
                return nth != nil
            case .nthWeekday:
                if literal("null") { return true }
                nthWeekday = readInteger()
                return nthWeekday != nil
            case .fromDone:
                fromDone = literal("true")
                return fromDone || literal("false")
            case .count:
                if literal("null") { return true }
                count = readInteger()
                return count != nil
            case .until:
                if literal("null") { return true }
                until = readString()
                return until != nil
            }
        }

        private mutating func readFrequency() -> Freq? {
            let tagged = take(0x7B)
            guard let name = readString(), let freq = Freq(rawValue: name) else { return nil }
            if tagged {
                guard take(0x3A), literal("null"), take(0x7D) else { return nil }
            }
            return freq
        }

        // Like serde's IgnoredAny, keep only the open containers, not their values.
        private mutating func skipValue() -> Bool {
            var closers: [UInt8] = []
            while let first = token() {
                switch first {
                case 0x5B:
                    index += 1
                    if !take(0x5D) {
                        closers.append(0x5D)
                        continue
                    }
                case 0x7B:
                    index += 1
                    if !take(0x7D) {
                        guard skipKey() else { return false }
                        closers.append(0x7D)
                        continue
                    }
                case 0x22:
                    guard readString(decode: false) != nil else { return false }
                case 0x6E:
                    guard literal("null") else { return false }
                case 0x74:
                    guard literal("true") else { return false }
                case 0x66:
                    guard literal("false") else { return false }
                case 0x2D, 0x30...0x39:
                    guard numberIsInteger() != nil else { return false }
                default: return false
                }

                while let closer = closers.last, take(closer) {
                    closers.removeLast()
                }
                guard let closer = closers.last else { return true }
                guard take(0x2C) else { return false }
                if closer == 0x7D, !skipKey() { return false }
            }
            return false
        }

        private mutating func skipKey() -> Bool {
            readString(decode: false) != nil && take(0x3A)
        }

        private mutating func readString(decode: Bool = true) -> String? {
            guard take(0x22) else { return nil }
            var out: [UInt8] = []
            while let current = byte {
                index += 1
                if current == 0x22 { return decode ? String(bytes: out, encoding: .utf8) : "" }
                if current == 0x5C {
                    guard let escape = byte else { return nil }
                    index += 1
                    if escape == 0x75 {
                        guard let first = hex4() else { return nil }
                        // Ignored strings validate hex escapes but not surrogate pairing.
                        if decode {
                            guard let scalar = readScalar(first) else { return nil }
                            out.append(contentsOf: String(scalar).utf8)
                        }
                    } else {
                        guard let escaped = escapedByte(escape) else { return nil }
                        if decode { out.append(escaped) }
                    }
                } else {
                    guard current >= 0x20 else { return nil }
                    if decode { out.append(current) }
                }
            }
            return nil
        }

        private mutating func readScalar(_ first: UInt32) -> UnicodeScalar? {
            guard (0xD800...0xDBFF).contains(first) else { return UnicodeScalar(first) }
            guard index + 1 < bytes.count, bytes[index] == 0x5C, bytes[index + 1] == 0x75 else { return nil }
            index += 2
            guard let second = hex4(), (0xDC00...0xDFFF).contains(second) else { return nil }
            return UnicodeScalar(0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00))
        }

        private func escapedByte(_ escape: UInt8) -> UInt8? {
            switch escape {
            case 0x22, 0x5C, 0x2F: return escape
            case 0x62: return 0x08
            case 0x66: return 0x0C
            case 0x6E: return 0x0A
            case 0x72: return 0x0D
            case 0x74: return 0x09
            default: return nil
            }
        }

        private mutating func readInteger<T: FixedWidthInteger>() -> T? {
            guard token() != nil else { return nil }
            let start = index
            guard numberIsInteger() == true, T.isSigned || bytes[start] != 0x2D,
                  let raw = String(bytes: bytes[start..<index], encoding: .utf8), raw != "-0" else { return nil }
            return T(raw, radix: 10)
        }

        // Scan JSON number syntax without converting an ignored number or exponent.
        private mutating func numberIsInteger() -> Bool? {
            if byte == 0x2D { index += 1 }
            if byte == 0x30 {
                index += 1
                if isDigit { return nil }
            } else if !readDigits() {
                return nil
            }
            var integer = true
            if byte == 0x2E {
                integer = false
                index += 1
                guard readDigits() else { return nil }
            }
            if byte == 0x65 || byte == 0x45 {
                integer = false
                index += 1
                if byte == 0x2B || byte == 0x2D { index += 1 }
                guard readDigits() else { return nil }
            }
            return integer
        }

        private mutating func readDigits() -> Bool {
            let start = index
            while isDigit { index += 1 }
            return start != index
        }

        private var isDigit: Bool {
            guard let byte else { return false }
            return (0x30...0x39).contains(byte)
        }

        private var byte: UInt8? {
            index < bytes.count ? bytes[index] : nil
        }

        private mutating func token() -> UInt8? {
            while let byte {
                switch byte {
                case 0x20, 0x09, 0x0A, 0x0D: index += 1
                default: return byte
                }
            }
            return nil
        }

        private mutating func take(_ expected: UInt8) -> Bool {
            guard token() == expected else { return false }
            index += 1
            return true
        }

        private mutating func literal(_ word: String) -> Bool {
            _ = token()
            guard bytes[index...].starts(with: word.utf8) else { return false }
            index += word.utf8.count
            return true
        }

        private mutating func hex4() -> UInt32? {
            var value: UInt32 = 0
            for _ in 0..<4 {
                guard let byte else { return nil }
                let digit: UInt8
                switch byte {
                case 0x30...0x39: digit = byte - 0x30
                case 0x41...0x46: digit = byte - 0x41 + 10
                case 0x61...0x66: digit = byte - 0x61 + 10
                default: return nil
                }
                index += 1
                value = (value << 4) | UInt32(digit)
            }
            return value
        }
    }

    private static func execute(_ db: OpaquePointer, _ sql: String, _ values: [String] = []) throws {
        try statement(db, sql, values) { statement in
            guard sqlite3_step(statement) == SQLITE_DONE else { throw failure(db) }
        }
    }

    private static func statement<T>(
        _ db: OpaquePointer,
        _ sql: String,
        _ values: [String] = [],
        _ body: (OpaquePointer) throws -> T
    ) throws -> T {
        var handle: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &handle, nil) == SQLITE_OK, let statement = handle else { throw failure(db) }
        defer { sqlite3_finalize(statement) }
        for (index, value) in values.enumerated() {
            guard let count = Int32(exactly: value.utf8.count) else { throw Failure("SQLite value too large") }
            let status = value.withCString { text in
                sqlite3_bind_text(statement, Int32(index + 1), text, count, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            }
            guard status == SQLITE_OK else { throw failure(db) }
        }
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
