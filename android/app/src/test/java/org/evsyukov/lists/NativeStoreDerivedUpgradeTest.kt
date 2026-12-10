package org.evsyukov.lists

import android.app.Application
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import java.io.File
import java.security.MessageDigest

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class NativeStoreDerivedUpgradeTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val derived = listOf("lists", "tasks", "task_tags", "attachments", "filters")
    private val service = listOf("fields", "peers", "outbox", "kept", "caldav_calendars", "caldav_items")
    private val longTag = "я".repeat(99)
    private val boundaryTag = "я".repeat(98)
    private val goneHash = "a".repeat(64)
    private val keptHash = "b".repeat(64)
    private val noDelete = DatabaseErrorHandler { error("test reader must not delete ${it.path}") }
    private val noteBody by lazy { "  " + "a".repeat(65_528) + "🧪éя".repeat(300_000) }
    private val noteValue by lazy { " \t\r\n\"$noteBody\\u0000  \"\r\n " }
    private val repeatValue = """ { "z":1e1, "a":{"z":-0,"y":18446744073709551615,"x":1.00,"a":"\u0000\/\u00e9"}, "z":1E+02 } """
    private val specValue = """ { "\ud800\udc00":1, "\ue000":2, "f":[2e16,1e-6,5e-324,18446744073709551616] } """

    @Test
    fun rebuildsRealV4LikeRustAndReopensWithoutWriting() {
        val reader = System.getenv("LISTS_RUST_READER")
        if (System.getenv("GITHUB_ACTIONS") != "true") assumeTrue("set LISTS_RUST_READER to run the Rust comparison", reader != null)
        val cli = File(checkNotNull(reader) { "current Rust lists example is required in CI" })
        check(cli.isAbsolute && cli.canExecute())
        val kotlin = legacyFile()
        enrich(kotlin)
        edit(kotlin) {
            it.execSQL(
                "INSERT INTO fields VALUES('task','cycle-b','notes',?,'900000000000-0000-aaaaaaaaaaaa',1)",
                arrayOf(noteValue),
            )
        }
        val rust = File(temp.newFolder(), "lists.sqlite")
        kotlin.copyTo(rust)
        val before = read(kotlin) { db -> preserved(db) }
        assertEquals(before, read(rust) { db -> preserved(db) })
        assertLongNote(kotlin, projected = false)
        assertEquals("2" to "4", versions(rust))
        assertEquals(listOf(listOf(longTag)), read(kotlin) { it.rows("SELECT tag FROM task_tags WHERE tag='$longTag'") })
        assertEquals(listOf(listOf(goneHash), listOf(keptHash)), read(kotlin) { it.rows("SELECT sha256 FROM blobs_uploaded ORDER BY 1") })

        val outcome = NativeStore(kotlin).upgradeDerived()
        assertNotNull(outcome)
        assertNull(outcome?.closeFailure)
        assertEquals("Kotlin must commit before any current Rust open", "2" to "5", versions(kotlin))
        assertEquals(before, read(kotlin) { db -> preserved(db) })
        assertLongNote(kotlin, projected = true)
        read(kotlin) { db ->
            assertEquals(
                """{"a":{"a":"\u0000/é","x":1.0,"y":18446744073709551615,"z":-0.0},"z":100.0}""",
                db.rows("SELECT repeat FROM tasks WHERE id='cycle-b'").single().single(),
            )
            assertEquals(
                """{"f":[2e+16,1e-6,5e-324,1.8446744073709552e+19],"${'\uE000'}":2,"𐀀":1}""",
                db.rows("SELECT spec FROM filters WHERE id='fixture-filter'").single().single(),
            )
            assertEquals(listOf(listOf(null, "", null)), db.rows("SELECT repeat,notes,due FROM tasks WHERE id='invalid-json'"))
        }
        assertFalse(File(kotlin.parentFile, "backups").exists())
        val migrated = read(kotlin, ::projected)
        assertEquals(emptyList<List<Any?>>(), read(kotlin) { it.rows("SELECT tag FROM task_tags WHERE tag='$longTag'") })
        assertEquals(listOf(listOf(boundaryTag)), read(kotlin) { it.rows("SELECT tag FROM task_tags WHERE tag='$boundaryTag'") })
        assertEquals(listOf(listOf(keptHash)), read(kotlin) { it.rows("SELECT sha256 FROM blobs_uploaded") })
        assertEquals(
            listOf(listOf("cycle-a", null, "test-list", 1L), listOf("cycle-b", "cycle-a", "test-list", 1L)),
            read(kotlin) { it.rows("SELECT id,eff_parent,eff_list,eff_deleted FROM tasks WHERE id LIKE 'cycle-%' ORDER BY id") },
        )
        assertEquals("ok", read(kotlin) { it.rows("PRAGMA integrity_check").single().single() })

        val process = ProcessBuilder(cli.path, rust.parentFile!!.path, "list").redirectErrorStream(true).start()
        val output = process.inputStream.bufferedReader().use { it.readText() }
        assertEquals(output, 0, process.waitFor())
        assertEquals("2" to "5", versions(rust))
        assertEquals(before, read(rust) { db -> preserved(db) })
        assertLongNote(rust, projected = true)
        assertEquals(migrated, read(rust, ::projected))
        assertFalse(File(rust.parentFile, "backups").exists())

        val bytes = digest(kotlin)
        assertNull(NativeStore(kotlin).upgradeDerived())
        assertEquals(bytes, digest(kotlin))
        assertEquals("2" to "5", versions(kotlin))
        assertEquals(migrated, read(kotlin, ::projected))
        assertEquals(before, read(kotlin) { db -> preserved(db) })
        assertFalse(File(kotlin.parentFile, "backups").exists())
    }

    @Test
    fun schemaErrorDuringRebuildRollsBackOldVersionAndRows() {
        val file = legacyFile()
        enrich(file)
        edit(file) { db ->
            // The old index is disposable; an identically named index on a persistent table is
            // not. It collides only when the rebuild reaches CREATE INDEX after dropping tables.
            db.execSQL("DROP INDEX attachments_task")
            db.execSQL("CREATE INDEX attachments_task ON fields(stamp)")
        }
        val before = read(file) { db -> logical(db) }
        val error = runCatching { NativeStore(file).upgradeDerived() }.exceptionOrNull()
        assertTrue("expected the rebuild's index collision, got $error", error is SQLiteException)
        assertTrue(error?.message.orEmpty(), error?.message?.contains("index attachments_task already exists") == true)
        assertEquals("2" to "4", versions(file))
        assertEquals(before, read(file) { db -> logical(db) })
        assertFalse(File(file.parentFile, "backups").exists())

        val notText = legacyFile()
        edit(notText) { db ->
            // These bytes spell valid JSON, but Rust's String read rejects a BLOB register.
            db.execSQL("INSERT INTO fields VALUES('task','bad-type','notes',x'227822','900000000000-0000-aaaaaaaaaaaa',1)")
        }
        val beforeTypeError = read(notText, ::logical)
        val typeError = runCatching { NativeStore(notText).upgradeDerived() }.exceptionOrNull()
        assertTrue(typeError?.message.orEmpty(), typeError?.message?.contains("field register value is not TEXT") == true)
        assertEquals("2" to "4", versions(notText))
        assertEquals(beforeTypeError, read(notText, ::logical))
        assertFalse(File(notText.parentFile, "backups").exists())
    }

    @Test
    fun refusesUnsupportedOrDamagedFilesBeforeOpeningWritable() {
        for ((schema, version) in listOf("1" to "4", "2" to "3", "2" to "6", "3" to "4", "2" to "invalid")) {
            val file = legacyFile()
            edit(file) { db ->
                db.execSQL("UPDATE meta SET value=? WHERE key='schema_version'", arrayOf(schema))
                db.execSQL("UPDATE meta SET value=? WHERE key='derived_version'", arrayOf(version))
            }
            assertReadOnlyRefusal(file, "unsupported data schema")
        }
        val damaged = legacyFile()
        edit(damaged) { it.execSQL("DROP TABLE filters") }
        assertReadOnlyRefusal(damaged, "damaged database")

        val generatedMeta = legacyFile()
        edit(generatedMeta) { db ->
            db.execSQL("ALTER TABLE meta RENAME TO old_meta")
            db.execSQL(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, payload TEXT NOT NULL, " +
                    "value TEXT GENERATED ALWAYS AS (payload) STORED) WITHOUT ROWID",
            )
            db.execSQL("INSERT INTO meta(key,payload) SELECT key,value FROM old_meta")
            db.execSQL("DROP TABLE old_meta")
        }
        assertEquals("2" to "4", versions(generatedMeta))
        assertReadOnlyRefusal(generatedMeta, "damaged database")
    }

    private fun assertReadOnlyRefusal(file: File, diagnostic: String) {
        val before = digest(file)
        var writable = false
        val error = runCatching {
            NativeStore(file, closeDatabase = { db ->
                writable = writable || !db.isReadOnly
                db.close()
            }).upgradeDerived()
        }.exceptionOrNull()
        assertFalse("refusal must precede the writable open", writable)
        assertTrue("expected $diagnostic, got $error", error?.message?.startsWith(diagnostic) == true)
        assertEquals(before, digest(file))
        assertFalse(File(file.parentFile, "backups").exists())
    }

    private fun legacyFile(): File {
        val file = File(temp.newFolder(), "lists.sqlite")
        checkNotNull(javaClass.getResourceAsStream("/derived-v4/lists.sqlite")).use { input ->
            file.outputStream().use { input.copyTo(it) }
        }
        assertEquals("633577d69bdcd9a14a4dbdd92614f59d0ace5a5fb4a1ead15e6485041bb85132", digest(file))
        assertEquals("2" to "4", versions(file))
        read(file) { db ->
            assertEquals("ok", db.rows("PRAGMA integrity_check").single().single())
            assertEquals(26L, db.rows("SELECT count(*) FROM fields").single().single())
            assertEquals(5L, db.rows("SELECT count(*) FROM tasks").single().single())
        }
        return file
    }

    /** Edge cases added on a disposable release store; version tags remain untouched. */
    private fun enrich(file: File) = edit(file) { db ->
        fun field(kind: String, id: String, name: String, json: String, tick: Int = 0) {
            val stamp = "900000000000-000$tick-aaaaaaaaaaaa"
            db.execSQL("INSERT INTO fields VALUES(?,?,?,?,?,?)", arrayOf(kind, id, name, json, stamp, tick % 2))
        }
        // Isolate Rust migrate/settle from the separate R112 authoritative tidy on Store.open.
        db.execSQL("INSERT INTO meta VALUES('tidy_hold','1')")
        field("list", "test-list", "name", "\"Fixture list\"")
        field("list", "inbox", "deleted", "true")
        field("task", "cycle-a", "list", "\"test-list\"")
        field("task", "cycle-a", "parent", "\"cycle-b\"", 2)
        field("task", "cycle-a", "deleted", "true")
        field("task", "cycle-a", "priority", "99")
        field("task", "cycle-b", "parent", "\"cycle-a\"", 1)
        field("task", "cycle-b", "done", "\"2026-12-20\"", 1)
        field("task", "cycle-b", "wont", "\"2026-12-20\"")
        field("task", "cycle-b", "repeat", repeatValue)
        field("task", "invalid-json", "repeat", """{"dup":1e400,"dup":0}""")
        field("task", "invalid-json", "notes", "\"not\u0000json\"")
        field("task", "invalid-json", "due", "")
        field("task", "cycle-b", "tag:$longTag", "true")
        field("task", "cycle-b", "tag:$boundaryTag", "true")
        field("task", "cycle-b", "tag:off", "false")
        field("attachment", "fixture-file", "task", "\"cycle-b\"")
        field("attachment", "fixture-file", "size", "-12")
        field("attachment", "fixture-file", "sha256", "\"$keptHash\"")
        field("filter", "fixture-filter", "spec", specValue)
        field("blob", goneHash, "gone", "true")
        field("unknown", "future-register", "value", "true")
        db.execSQL("INSERT INTO task_tags VALUES('cycle-b',?)", arrayOf(longTag))
        db.execSQL("INSERT INTO lists(id,name) VALUES('stale-list','must disappear')")
        db.execSQL("INSERT INTO blobs_uploaded VALUES(?),(?)", arrayOf(goneHash, keptHash))
        db.execSQL("INSERT INTO peers VALUES('aaaaaaaaaaaa',7)")
        db.execSQL("INSERT INTO outbox VALUES(1,x'0001ff',2)")
    }

    private fun versions(file: File): Pair<String, String> = read(file) { db ->
        val values = db.rows("SELECT value FROM meta WHERE key IN ('schema_version','derived_version') ORDER BY key")
        (values[1].single() as String) to (values[0].single() as String)
    }

    private fun digest(file: File): String =
        MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }

    private fun assertLongNote(file: File, projected: Boolean) = read(file) { db ->
        fun assertText(column: String, from: String, expected: String) {
            val bytes = expected.toByteArray()
            assertTrue("fixture must exceed the Android cursor window", bytes.size > 2 * 1024 * 1024)
            assertEquals(listOf(listOf("text", bytes.size.toLong())), db.rows("SELECT typeof($column),length(CAST($column AS BLOB)) $from"))
            val actual = ByteArray(bytes.size)
            for (offset in bytes.indices step 100_000) {
                db.rawQuery("SELECT substr(CAST($column AS BLOB),?,100000) $from", arrayOf((offset + 1).toString())).use {
                    assertTrue(it.moveToFirst())
                    it.getBlob(0).copyInto(actual, offset)
                }
            }
            assertArrayEquals(bytes, actual)
        }
        assertText("value", "FROM fields WHERE kind='task' AND id='cycle-b' AND field='notes'", noteValue)
        if (projected) assertText("notes", "FROM tasks WHERE id='cycle-b'", "$noteBody\u0000  ")
    }

    private fun preserved(db: SQLiteDatabase) = db.contents(service - "fields") +
        ("fields" to db.rows(
            "SELECT kind,id,field,CASE WHEN kind<>'task' OR id<>'cycle-b' OR field<>'notes' THEN CAST(value AS BLOB) END," +
                "typeof(value),stamp,dirty FROM fields ORDER BY 1,2,3",
        )) +
        ("meta" to db.rows("SELECT * FROM meta WHERE key<>'derived_version' ORDER BY key"))

    private fun projected(db: SQLiteDatabase) = db.contents(derived - "tasks" + "blobs_uploaded") +
        ("tasks" to db.rows(
            "SELECT id,list_id,parent_id,parent_stamp,title,CASE WHEN id<>'cycle-b' THEN notes END,start,due,priority,repeat,remind,pos," +
                "done,done_stamp,wont,deleted,purged,log_of,project,eff_parent,eff_list,eff_deleted FROM tasks ORDER BY id",
        )) +
        derived.associate { table -> "columns:$table" to db.rows("PRAGMA table_info($table)") } +
        ("indexes" to db.rows("SELECT name,tbl_name FROM sqlite_master WHERE type='index' ORDER BY name"))

    private fun logical(db: SQLiteDatabase) = db.contents(derived + service + listOf("blobs_uploaded", "meta")) +
        ("schema" to db.rows("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"))

    private fun SQLiteDatabase.contents(tables: List<String>) = tables.associateWith { table ->
        rows("SELECT * FROM $table ORDER BY " + if (table == "fields") "1,2,3" else if (table == "task_tags") "1,2" else "1")
    }

    private fun SQLiteDatabase.rows(sql: String): List<List<Any?>> = rawQuery(sql, null).use { cursor ->
        buildList {
            while (cursor.moveToNext()) {
                add(List(cursor.columnCount) { column ->
                    when (cursor.getType(column)) {
                        Cursor.FIELD_TYPE_NULL -> null
                        Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(column)
                        Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(column)
                        Cursor.FIELD_TYPE_BLOB -> cursor.getBlob(column).toList()
                        else -> cursor.getString(column)
                    }
                })
            }
        }
    }

    private fun <T> read(file: File, block: (SQLiteDatabase) -> T): T =
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS, noDelete)
            .use(block)

    private fun edit(file: File, block: (SQLiteDatabase) -> Unit) {
        SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use { db ->
            block(db)
            check(db.rows("PRAGMA wal_checkpoint(TRUNCATE)").single().first() == 0L)
        }
        check(listOf("-wal", "-journal").none { File(file.path + it).length() > 0 })
    }
}
