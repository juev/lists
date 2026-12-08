package org.evsyukov.lists

import android.database.sqlite.SQLiteDatabase
import org.json.JSONObject
import java.io.File

internal class NativeStore(private val file: File) {
    fun rename(id: String, title: String, now: ULong) {
        // Match Rust's Unicode White_Space rather than Java's additional control separators.
        val trimmed = title.trim { (it.isWhitespace() && it !in '\u001c'..'\u001f') || it == '\u0085' }
        require(id.isNotEmpty() && id.toByteArray().size <= 200 && trimmed.isNotEmpty()) { "invalid task id or title" }
        val flags = SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING
        SQLiteDatabase.openDatabase(file.path, null, flags).use { db ->
            db.beginTransactionNonExclusive()
            try {
                val (schema, derived, device, last) =
                    db.rawQuery(
                        """
                        SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
                               coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
                               coalesce((SELECT value FROM meta WHERE key='device'), ''),
                               coalesce((SELECT max(stamp) FROM fields), '')
                        """.trimIndent(),
                        null,
                    ).use { row ->
                        check(row.moveToFirst())
                        (0 until 4).map(row::getString)
                    }
                check(schema == "2" && derived == "5") { "unsupported data schema" }
                check(LogicalClock.valid("000000000000-0000-$device") && (last.isEmpty() || LogicalClock.valid(last))) {
                    "invalid stored clock"
                }
                val stamp = LogicalClock(device, last).tick(now)
                check(LogicalClock.valid(stamp)) { "clock exceeds the stamp range" }
                // The SQLite shipped on Android 8 predates UPSERT; a register has no dependent rows.
                db.execSQL(
                    "INSERT OR REPLACE INTO fields(kind,id,field,value,stamp,dirty) VALUES('task',?,'title',?,?,1)",
                    arrayOf(id, JSONObject.quote(trimmed), stamp),
                )
                val count =
                    db.compileStatement("UPDATE tasks SET title=? WHERE id=? AND purged=0").use { statement ->
                        statement.bindString(1, trimmed)
                        statement.bindString(2, id)
                        statement.executeUpdateDelete()
                    }
                check(count == 1) { "task not found" }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
        }
    }
}
