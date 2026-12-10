package org.evsyukov.lists

import android.app.Application
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import uniffi.lists_core.Priority
import uniffi.lists_core.SortMode
import uniffi.lists_core.TaskList
import java.io.File
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class NativeStoreListsTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val noDelete = DatabaseErrorHandler { error("test reader must not delete ${it.path}") }

    @Test
    fun listsMatchRustOnIndependentFixturesAndReadTheLiveWal() {
        val path = System.getenv("LISTS_RUST_LISTS_PROBE")
        assumeTrue("set LISTS_RUST_LISTS_PROBE to the built lists-probe example", path != null)
        val cli = File(checkNotNull(path))
        check(cli.isAbsolute && cli.canExecute())
        val rust = database()
        val kotlin = database()
        val fixture = runProbe(cli, rust, "fixture")
        assertEquals(fixture.stderr, 0, fixture.exit)
        // The Rust fixture writer has exited and no committed frames live outside main.
        assertEquals(0L, sidecar(rust, "-wal").length())
        rust.copyTo(kotlin)

        openDb(rust, writable = true).use { db ->
            distinguishLists(db)
            checkpoint(db)
        }
        openDb(kotlin, writable = true).use { live ->
            assertEquals(listOf(listOf("wal")), live.rows("PRAGMA journal_mode"))
            live.rows("PRAGMA wal_autocheckpoint=0")
            checkpoint(live)
            val checkpointedMain = kotlin.readBytes().toList()
            assertEquals(listOf(listOf("")), live.rows("SELECT name FROM lists WHERE id='inbox'"))
            distinguishLists(live)
            assertEquals("the name change must be WAL-only", checkpointedMain, kotlin.readBytes().toList())
            assertTrue("expected uncheckpointed WAL frames", sidecar(kotlin, "-wal").length() > 32L)
            assertEquals(listOf(listOf("text", "57414C00F09F9A80")), live.rows("SELECT typeof(name), hex(name) FROM lists WHERE id='inbox'"))

            val ids = live.rows("SELECT name,id FROM lists WHERE id<>'inbox'").associate { (name, id) -> name as String to id as String }
            val expected = listOf(
                TaskList("inbox", "WAL\u0000🚀", "", "", SortMode.MANUAL, false, Priority.NONE, false, false, 1u),
                TaskList(ids.getValue("Личное"), "Личное", "", "", SortMode.TITLE, false, Priority.HIGH, false, true, 1u),
            ) + listOf(
                TaskList(ids.getValue("Projects 🚀"), "Projects 🚀", "#ff0000", "star.fill", SortMode.DUE, true, Priority.MEDIUM, true, false, 2u),
                TaskList(ids.getValue("zeta"), "zeta", "", "flag", SortMode.START, true, Priority.NONE, false, false, 1u),
            ).sortedBy { it.id } + TaskList(ids.getValue("Ωmega"), "Ωmega", "#00ff00", "bolt", SortMode.PRIORITY, true, Priority.LOW, true, false, 0u)
            assertDistinguishes(live, expected)

            val before = logical(live)
            assertEquals("fixtures differ before calling Rust", before, openDb(rust).use(::logical))
            val candidateBytes = dataFiles(kotlin)
            assertEquals(expected, oracleRows(runProbe(cli, rust, "lists")))
            assertEquals("the reference changed its logical fixture", before, openDb(rust).use(::logical))
            assertEquals("the reference touched the candidate's main/WAL", candidateBytes, dataFiles(kotlin))
            checkedRead(kotlin, live) { store -> assertEquals(expected, store.lists()) }

            // Each malformed row is last; the CLI must emit no partial result, and Kotlin must throw.
            for ((column, bad, diagnostic) in listOf(
                Triple("name", "X'41'", "invalid text column"),
                Triple("name", "CAST(X'FFFE' AS TEXT)", "invalid list text encoding"),
                Triple("show_done", "'not an integer'", "invalid integer column"),
            )) {
                val last = expected.last()
                val update = "UPDATE lists SET $column=$bad WHERE id=?"
                val args = arrayOf<Any>(last.id)
                live.execSQL(update, args)
                openDb(rust, writable = true).use { it.execSQL(update, args) }
                val malformed = logical(live)
                assertEquals(malformed, openDb(rust).use(::logical))
                val beforeReject = dataFiles(kotlin)
                val rejected = runProbe(cli, rust, "lists")
                assertTrue("Rust must reject $column=$bad: ${rejected.stderr}", rejected.exit != 0 && rejected.stderr.contains("Storage"))
                assertEquals("Rust emitted a partial projection", "", rejected.stdout)
                assertEquals(malformed, openDb(rust).use(::logical))
                assertEquals(beforeReject, dataFiles(kotlin))
                checkedRead(kotlin, live) { store -> assertRefused(diagnostic) { store.lists() } }
                val restore = "UPDATE lists SET name=?, show_done=4294967296 WHERE id=?"
                live.execSQL(restore, arrayOf(last.name, last.id))
                openDb(rust, writable = true).use { it.execSQL(restore, arrayOf(last.name, last.id)) }
            }
        }
    }

    @Test
    fun listsRefuseMissingAndDamagedPathsWithoutChangingThem() {
        val file = database()
        assertRefused("database not found") { NativeStore(file).lists() }
        assertEquals(emptyList<String>(), file.parentFile!!.list()!!.toList())
        file.writeText("not a database".repeat(10))
        val before = dataFiles(file)
        assertRefused("damaged database") { NativeStore(file).lists() }
        assertEquals(before, dataFiles(file))
        assertEquals(listOf(file.name), file.parentFile!!.list()!!.toList())
    }

    @Test
    fun listsRefuseOldDerivedAndUnknownSchemaWithoutUpgrading() {
        val file = database()
        checkNotNull(javaClass.getResourceAsStream("/derived-v4/lists.sqlite")).use { input ->
            file.outputStream().use { input.copyTo(it) }
        }
        openDb(file).use { db ->
            checkedRead(file, db) { store ->
                assertRefused("observed schema_version=2, derived_version=4") { store.lists() }
            }
        }
        val unknownSchema = database()
        file.copyTo(unknownSchema)
        val versions = "SELECT key,value FROM meta WHERE key IN ('schema_version','derived_version') ORDER BY key"
        openDb(unknownSchema, writable = true).use { live ->
            assertEquals(listOf(listOf("wal")), live.rows("PRAGMA journal_mode"))
            live.rows("PRAGMA wal_autocheckpoint=0")
            // The historical fixture has the columns this projection needs. Set a supported tag
            // on this copy and prove it is readable before varying only schema_version.
            live.execSQL("UPDATE meta SET value='5' WHERE key='derived_version'")
            checkpoint(live)
            assertEquals(0L, sidecar(unknownSchema, "-wal").length())
            assertEquals(listOf(listOf("derived_version", "5"), listOf("schema_version", "2")), live.rows(versions))
            checkedRead(unknownSchema, live) { store ->
                assertEquals(listOf("inbox"), store.lists().map { it.id })
            }

            val before = unknownSchema.readBytes().toList()
            live.execSQL("UPDATE meta SET value='999' WHERE key='schema_version'")
            assertEquals("schema_version change must be WAL-only", before, unknownSchema.readBytes().toList())
            assertTrue(sidecar(unknownSchema, "-wal").length() > 32L)
            openDb(unknownSchema).use { reader ->
                assertEquals(listOf(listOf("derived_version", "5"), listOf("schema_version", "999")), reader.rows(versions))
            }
            checkedRead(unknownSchema, live) { store ->
                assertRefused("observed schema_version=999, derived_version=5") { store.lists() }
            }
        }
    }

    private fun distinguishLists(db: SQLiteDatabase) {
        db.execSQL("UPDATE lists SET pos=CASE name WHEN 'Gone' THEN '' WHEN 'Личное' THEN 'a' WHEN 'Ωmega' THEN 'z' ELSE 'm' END")
        db.execSQL("UPDATE lists SET pos='zz', name=CAST(X'57414C00F09F9A80' AS TEXT), sort='future-sort', default_priority=4294967298 WHERE id='inbox'")
        db.execSQL("UPDATE lists SET show_done=4294967296, default_due=-2 WHERE name='Ωmega'")
        db.execSQL("UPDATE lists SET archived=-1 WHERE name='Личное'")
        db.execSQL("UPDATE tasks SET list_id='inbox' WHERE title='A open'")
        db.execSQL("INSERT INTO tasks(id,eff_list,log_of) SELECT 'kotlin-log', id, 'source' FROM lists WHERE name='Projects 🚀'")
        db.execSQL("INSERT INTO tasks(id,eff_list,eff_deleted) SELECT 'kotlin-deleted', id, 1 FROM lists WHERE name='Projects 🚀'")
        // Prefer a backwards tie when ORDER BY omits the last key, rather than relying on incidental table order.
        db.execSQL("CREATE INDEX kotlin_lists_tie ON lists(deleted, (id != 'inbox'), pos, id DESC)")
    }

    private fun assertDistinguishes(db: SQLiteDatabase, expected: List<TaskList>) {
        val ids = expected.map { listOf(it.id) }
        val order = "l.id != 'inbox', l.pos, l.id"
        val live = "SELECT l.id FROM lists l WHERE l.deleted=0 ORDER BY "
        assertEquals(ids, db.rows(live + order))
        assertEquals("dropping id must reverse the tied pair", ids.take(2) + ids.subList(2, 4).reversed() + ids.takeLast(1),
            db.rows(live + "l.id != 'inbox', l.pos"))
        for (changed in listOf(live + "l.pos, l.id", live + "l.id != 'inbox', l.id", live.replace("l.deleted=0", "l.deleted=0 AND l.archived=0") + order,
            live.replace("l.deleted=0", "1") + order)) {
            assertFalse("order/filter control must differ: $changed", ids == db.rows(changed))
        }
        val terms = listOf("t.eff_list=l.id", "t.eff_parent IS NULL", "t.done IS NULL", "t.eff_deleted=0", "t.log_of IS NULL", "t.project=0")
        fun counts(filters: List<String>) = db.rows("SELECT (SELECT count(*) FROM tasks t WHERE ${filters.joinToString(" AND ")}) FROM lists l WHERE l.deleted=0 ORDER BY $order")
        val counts = expected.map { listOf(it.openCount.toLong()) }
        assertEquals(counts, counts(terms))
        for (term in terms) assertFalse("count control must distinguish $term", counts == counts(terms - term))
        assertFalse("raw-list control must differ", counts == counts(terms.toMutableList().apply { this[0] = "t.list_id=l.id" }))
        assertFalse("raw-deletion control must differ", counts == counts(terms - "t.eff_deleted=0" + "t.deleted=0"))
    }

    private fun checkedRead(file: File, observer: SQLiteDatabase, action: (NativeStore) -> Unit) {
        val state = logical(observer)
        val bytes = dataFiles(file)
        val closed = mutableListOf<Boolean>()
        action(NativeStore(file, closeDatabase = { db ->
            closed += db.isReadOnly
            db.close()
        }))
        assertEquals("exactly one read-only handle must close", listOf(true), closed)
        // -shm is coordination state. Compare main and WAL, including presence, while the writer is still open.
        assertEquals(bytes, dataFiles(file))
        assertEquals(state, logical(observer))
        assertFalse(File(file.parentFile, "backups").exists())
    }

    private fun assertRefused(diagnostic: String, action: () -> Unit) {
        val failure = runCatching(action).exceptionOrNull()
        assertTrue("expected refusal '$diagnostic', got $failure", failure is IllegalStateException && failure.message.orEmpty().contains(diagnostic))
    }

    private fun logical(db: SQLiteDatabase) = listOf(
        "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name",
        "SELECT * FROM meta ORDER BY key",
        "SELECT * FROM fields ORDER BY kind,id,field",
        "SELECT id,typeof(name),hex(name),color,icon,sort,show_done,default_priority,default_due,pos,archived,deleted FROM lists ORDER BY id",
        "SELECT * FROM tasks ORDER BY id",
    ).map { db.rows(it) }

    private fun SQLiteDatabase.rows(sql: String): List<List<Any?>> = rawQuery(sql, null).use { cursor ->
        buildList {
            while (cursor.moveToNext()) {
                add(List(cursor.columnCount) { col ->
                    when (cursor.getType(col)) {
                        Cursor.FIELD_TYPE_NULL -> null
                        Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(col)
                        Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(col)
                        Cursor.FIELD_TYPE_BLOB -> cursor.getBlob(col).toList()
                        else -> cursor.getString(col)
                    }
                })
            }
        }
    }

    private fun database() = File(temp.newFolder(), "lists.sqlite")

    private fun sidecar(file: File, suffix: String) = File(file.path + suffix)

    private fun dataFiles(file: File) = listOf(file, sidecar(file, "-wal")).map { if (it.exists()) it.readBytes().toList() else null }

    private fun openDb(file: File, writable: Boolean = false): SQLiteDatabase = SQLiteDatabase.openDatabase(
        file.path, null,
        SQLiteDatabase.NO_LOCALIZED_COLLATORS or
            if (writable) SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING else SQLiteDatabase.OPEN_READONLY,
        noDelete,
    )

    private fun checkpoint(db: SQLiteDatabase) {
        assertEquals(0L, db.rows("PRAGMA wal_checkpoint(TRUNCATE)").single().first())
    }

    private data class ProbeResult(val exit: Int, val stdout: String, val stderr: String)

    private fun runProbe(cli: File, file: File, command: String): ProbeResult {
        val stdout = temp.newFile()
        val stderr = temp.newFile()
        val process = ProcessBuilder(cli.path, file.parentFile!!.path, command).redirectOutput(stdout).redirectError(stderr).start()
        try {
            check(process.waitFor(30, TimeUnit.SECONDS)) { "Rust $command timed out" }
            return ProbeResult(process.exitValue(), stdout.readText(), stderr.readText())
        } finally {
            if (process.isAlive) {
                process.destroyForcibly()
                process.waitFor(5, TimeUnit.SECONDS)
            }
        }
    }

    private fun oracleRows(result: ProbeResult): List<TaskList> {
        assertEquals(result.stderr, 0, result.exit)
        return result.stdout.lineSequence().filter(String::isNotBlank).map { line ->
            val obj = JSONObject(line)
            assertEquals(setOf("id", "name", "color", "icon", "sort", "show_done", "default_priority", "default_due_today", "archived", "open_count"),
                obj.keys().asSequence().toSet())
            TaskList(
                obj.get("id") as String, obj.get("name") as String, obj.get("color") as String, obj.get("icon") as String,
                SortMode.valueOf((obj.get("sort") as String).uppercase()), obj.get("show_done") as Boolean,
                Priority.entries[obj.get("default_priority") as Int], obj.get("default_due_today") as Boolean,
                obj.get("archived") as Boolean, (obj.get("open_count") as Int).also { check(it >= 0) }.toUInt(),
            )
        }.toList()
    }
}
