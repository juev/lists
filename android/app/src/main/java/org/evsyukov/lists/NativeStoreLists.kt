package org.evsyukov.lists

import android.database.Cursor
import uniffi.lists_core.Priority
import uniffi.lists_core.SortMode
import uniffi.lists_core.TaskList
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException

/** The core's Store.lists projection, not the picker's filtered list of choices. */
internal fun NativeStore.lists(): List<TaskList> = readCurrentProjection { db ->
    val decoder = db.rawQuery("PRAGMA encoding", null).use { row ->
        check(row.moveToFirst())
        when (row.getString(0)) {
            "UTF-8" -> Charsets.UTF_8
            "UTF-16le" -> Charsets.UTF_16LE
            "UTF-16be" -> Charsets.UTF_16BE
            else -> error("unsupported list text encoding")
        }.newDecoder()
    }
    db.rawQuery(LISTS_QUERY, null).use { row ->
        fun text(column: Int): String {
            check(row.getType(column) == Cursor.FIELD_TYPE_BLOB) { "invalid text column: ${row.getColumnName(column)}" }
            return try {
                decoder.decode(ByteBuffer.wrap(row.getBlob(column))).toString()
            } catch (error: CharacterCodingException) {
                throw IllegalStateException("invalid list text encoding: ${row.getColumnName(column)}", error)
            }
        }
        fun integer(column: Int): Long {
            check(row.getType(column) == Cursor.FIELD_TYPE_INTEGER) { "invalid integer column: ${row.getColumnName(column)}" }
            return row.getLong(column)
        }
        buildList {
            while (row.moveToNext()) {
                val id = text(0)
                val name = text(1)
                val color = text(2)
                val icon = text(3)
                val sort = when (text(4)) {
                    "due" -> SortMode.DUE
                    "priority" -> SortMode.PRIORITY
                    "title" -> SortMode.TITLE
                    "start" -> SortMode.START
                    else -> SortMode.MANUAL
                }
                val showDone = integer(5) != 0L
                val priority = when (integer(6)) {
                    1L -> Priority.LOW
                    2L -> Priority.MEDIUM
                    3L -> Priority.HIGH
                    else -> Priority.NONE
                }
                val defaultDueToday = integer(7) != 0L
                val archived = integer(8) != 0L
                val count = integer(9)
                check(count in 0L..UInt.MAX_VALUE.toLong()) { "open count out of range" }
                add(TaskList(id, name, color, icon, sort, showDone, priority, defaultDueToday, archived, count.toUInt()))
            }
        }
    }
}

// Match LIST_COLUMNS and Store.lists in core/src/store.rs. Fetch TEXT as raw bytes so
// CursorWindow's string conversion cannot silently truncate a NUL or replace malformed text.
private val LISTS_QUERY = """
    SELECT CASE WHEN typeof(l.id) = 'text' THEN CAST(l.id AS BLOB) END AS id,
           CASE WHEN typeof(l.name) = 'text' THEN CAST(l.name AS BLOB) END AS name,
           CASE WHEN typeof(l.color) = 'text' THEN CAST(l.color AS BLOB) END AS color,
           CASE WHEN typeof(l.icon) = 'text' THEN CAST(l.icon AS BLOB) END AS icon,
           CASE WHEN typeof(l.sort) = 'text' THEN CAST(l.sort AS BLOB) END AS sort,
           l.show_done, l.default_priority, l.default_due, l.archived,
           (SELECT count(*) FROM tasks t WHERE t.eff_list = l.id AND t.eff_parent IS NULL AND t.done IS NULL
               AND t.eff_deleted = 0 AND t.log_of IS NULL AND t.project = 0) AS open_count
    FROM lists l WHERE l.deleted = 0 ORDER BY l.id != 'inbox', l.pos, l.id
""".trimIndent()
