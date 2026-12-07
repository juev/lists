#if DEBUG
import AppKit
import SQLite3
import WebKit

@MainActor enum WasmMigrationProbe {
    private struct ProbeError: Error { let reason: String }

    static func runIfAsked() {
        guard let source = ProcessInfo.processInfo.environment["LISTS_DEBUG_WASM_PAGE"],
              let folder = Storage.debugDirectory else { return }
        let page = URL(fileURLWithPath: source)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: .zero, configuration: config)
        web.loadFileURL(page, allowingReadAccessTo: page)
        Timer.scheduledTimer(withTimeInterval: 45, repeats: false) { _ in
            print("FAIL: Lists app did not finish the Go/WASM probe")
            exit(1)
        }
        Task { @MainActor in
            do {
                while web.title != "PASS" {
                    if let title = web.title, title.hasPrefix("FAIL:") { throw ProbeError(reason: title) }
                    try await Task.sleep(for: .milliseconds(200))
                }
                let (id, title) = try await rename(web, path: folder.appendingPathComponent("lists.sqlite").path)
                let store = try Storage.openStore()
                guard try store.task(id: id).title == title else { throw ProbeError(reason: "Lists store missed the edit") }
                print("PASS: macOS Lists store read the Go/WASM rename")
                exit(0)
            } catch {
                print("FAIL: \(error)")
                exit(1)
            }
        }
    }

    private static func rename(_ web: WKWebView, path: String) async throws -> (String, String) {
    var db: OpaquePointer?
    let rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE, nil)
    defer { sqlite3_close(db) }
    guard rc == SQLITE_OK else { throw ProbeError(reason: "Cannot open fixture") }
    func check(_ condition: Bool) throws {
        if !condition { throw ProbeError(reason: String(cString: sqlite3_errmsg(db))) }
    }
    func exec(_ sql: String) throws {
        try check(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
    }
    func statement<T>(_ sql: String, _ params: [String], _ run: (OpaquePointer?) throws -> T) throws -> T {
        var stmt: OpaquePointer?
        try check(sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK)
        defer { sqlite3_finalize(stmt) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (i, value) in params.enumerated() {
            try check(sqlite3_bind_text(stmt, Int32(i + 1), value, -1, transient) == SQLITE_OK)
        }
        return try run(stmt)
    }
    try exec("BEGIN IMMEDIATE")
    defer { _ = sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }
    let (id, device, last) = try statement("SELECT id,(SELECT value FROM meta WHERE key='device'),(SELECT max(stamp) FROM fields) FROM tasks WHERE title=?", ["Квартальный отчёт"]) { stmt in
        try check(sqlite3_step(stmt) == SQLITE_ROW)
        guard let id = sqlite3_column_text(stmt, 0), let dev = sqlite3_column_text(stmt, 1), let last = sqlite3_column_text(stmt, 2) else {
            throw ProbeError(reason: "Missing fixture clock")
        }
        return (String(cString: id), String(cString: dev), String(cString: last))
    }
    let result = try await web.callAsyncJavaScript("return prepareRename(title, device, last, now)", arguments: [
        "title": "  Квартальный отчёт — native WASM  ", "device": device, "last": last,
        "now": Date().timeIntervalSince1970 * 1000,
    ], in: nil, contentWorld: .page)
    guard let values = result as? [String], values.count == 2, values[1] > last,
          values[1].hasSuffix("-" + device), values[1].range(of: "^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil else {
        throw ProbeError(reason: "Invalid Go/WASM rename")
    }
    let value = String(decoding: try JSONEncoder().encode(values[0]), as: UTF8.self)
    for (sql, params) in [
        ("UPDATE fields SET value=?,stamp=?,dirty=1 WHERE kind='task' AND field='title' AND id=?", [value, values[1], id]),
        ("UPDATE tasks SET title=? WHERE id=?", [values[0], id]),
    ] {
        try statement(sql, params) { stmt in
            try check(sqlite3_step(stmt) == SQLITE_DONE && sqlite3_changes(db) == 1)
        }
    }
    try exec("COMMIT")
    try check(sqlite3_wal_checkpoint_v2(db, nil, SQLITE_CHECKPOINT_TRUNCATE, nil, nil) == SQLITE_OK)
    return (id, values[0])
    }
}
#endif
