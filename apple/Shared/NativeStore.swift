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
