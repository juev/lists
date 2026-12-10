package org.evsyukov.lists

import android.app.Application
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteConstraintException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteException
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.SQLiteMode
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest

/**
 * A refusal must leave the database exactly as it was. These fixtures are created in the test, so
 * the regression needs neither the Rust oracle nor a machine-local legacy file.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], application = Application::class)
@SQLiteMode(SQLiteMode.Mode.NATIVE)
class NativeStoreRefusalTest {
    @get:Rule
    val temp = TemporaryFolder()

    /** A test reader must not repeat the production mistake of letting Android delete a file. */
    private val noDelete = object : DatabaseErrorHandler {
        override fun onCorruption(dbObj: SQLiteDatabase) =
            throw SQLiteDatabaseCorruptException("test reader refused to delete ${dbObj.path}")
    }

    private fun sha256(file: File): String =
        MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }

    private fun names(dir: File): List<String> = dir.listFiles().orEmpty().map { it.name }.sorted()

    /**
     * Android's default journal mode is TRUNCATE, which leaves a zero-length `-journal` after a
     * clean close. A store closed by the Rust core (DELETE) has none, so the fixtures drop it:
     * otherwise a refusal assertion about the directory would depend on this platform artifact.
     */
    private fun dropZeroLengthJournal(file: File) {
        val journal = File(file.path + "-journal")
        if (journal.isFile && journal.length() == 0L) journal.delete()
    }

    /** Every directory entry, not just the main file: a refusal must not leave a `-wal`/`-shm` behind. */
    private fun snapshot(dir: File): String =
        dir.listFiles().orEmpty().sortedBy { it.name }
            .joinToString(";") { "${it.name}:${it.length()}:${sha256(it)}" }

    private fun <T> readOnly(file: File, block: (SQLiteDatabase) -> T): T =
        SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use(block)

    private fun versions(file: File): Pair<String, String> =
        readOnly(file) { db ->
            db.rawQuery(
                "SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'),'')," +
                    " coalesce((SELECT value FROM meta WHERE key='derived_version'),'')",
                null,
            ).use { row ->
                check(row.moveToFirst())
                row.getString(0) to row.getString(1)
            }
        }

    private fun tableCount(file: File, name: String): Int =
        readOnly(file) { db ->
            db.rawQuery("SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?", arrayOf(name)).use { row ->
                check(row.moveToFirst())
                row.getInt(0)
            }
        }

    private fun titleRegister(file: File, id: String): Triple<String, String, Int> =
        readOnly(file) { db ->
            db.rawQuery("SELECT value,stamp,dirty FROM fields WHERE kind='task' AND id=? AND field='title'", arrayOf(id)).use {
                check(it.moveToFirst())
                Triple(it.getString(0), it.getString(1), it.getInt(2))
            }
        }

    private fun titleValue(file: File, id: String): Pair<String, String> =
        readOnly(file) { db ->
            db.rawQuery("SELECT value,stamp FROM fields WHERE kind='task' AND id=? AND field='title'", arrayOf(id)).use {
                check(it.moveToFirst())
                it.getString(0) to it.getString(1)
            }
        }

    private fun projectTitle(file: File, id: String): String =
        readOnly(file) { db ->
            db.rawQuery("SELECT title FROM tasks WHERE id=?", arrayOf(id)).use {
                check(it.moveToFirst())
                it.getString(0)
            }
        }

    private fun journalMode(file: File): String =
        readOnly(file) { db ->
            db.rawQuery("PRAGMA journal_mode", null).use {
                check(it.moveToFirst())
                it.getString(0)
            }
        }

    private fun integrity(file: File): String =
        readOnly(file) { db ->
            db.rawQuery("PRAGMA integrity_check", null).use {
                check(it.moveToFirst())
                it.getString(0)
            }
        }

    private fun pageSize(file: File): Int {
        val header = ByteArray(100)
        val read = file.inputStream().use { input ->
            var offset = 0
            while (offset < header.size) {
                val count = input.read(header, offset, header.size - offset)
                if (count < 0) break
                offset += count
            }
            offset
        }
        check(read == header.size)
        val size = ((header[16].toInt() and 0xff) shl 8) or (header[17].toInt() and 0xff)
        return if (size == 1) 65536 else size
    }

    /** Which write-target shape a fixture has; every other part matches the supported schema. */
    private enum class Projection {
        Supported,
        MissingTaskTitle,
        MissingFieldDirty,
        ExtraNotNullField,
        ExtraDefaultedField,
        UpdateRefusedByTrigger,
    }

    /** The register/projection shape both old fixtures and the current schema share. */
    private fun createDatabase(
        file: File,
        schema: String,
        derived: String,
        projection: Projection = Projection.Supported,
    ) {
        SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use { db ->
            db.execSQL("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID")
            val dirtyColumn = if (projection == Projection.MissingFieldDirty) "" else "dirty INTEGER NOT NULL DEFAULT 0,"
            val extraColumn = when (projection) {
                Projection.ExtraNotNullField -> "extra TEXT NOT NULL,"
                Projection.ExtraDefaultedField -> "extra TEXT NOT NULL DEFAULT 'seed',"
                else -> ""
            }
            db.execSQL(
                """
                CREATE TABLE fields (
                    kind TEXT NOT NULL,
                    id TEXT NOT NULL,
                    field TEXT NOT NULL,
                    value TEXT NOT NULL,
                    stamp TEXT NOT NULL,
                    $dirtyColumn
                    $extraColumn
                    PRIMARY KEY (kind, id, field)
                ) WITHOUT ROWID
                """.trimIndent(),
            )
            val titleColumn = if (projection == Projection.MissingTaskTitle) {
                "name TEXT NOT NULL DEFAULT '',"
            } else {
                "title TEXT NOT NULL DEFAULT '',"
            }
            db.execSQL(
                """
                CREATE TABLE tasks (
                    id TEXT PRIMARY KEY,
                    $titleColumn
                    purged INTEGER NOT NULL DEFAULT 0
                ) WITHOUT ROWID
                """.trimIndent(),
            )
            db.execSQL("INSERT INTO meta(key,value) VALUES('schema_version',?)", arrayOf(schema))
            db.execSQL("INSERT INTO meta(key,value) VALUES('derived_version',?)", arrayOf(derived))
            db.execSQL("INSERT INTO meta(key,value) VALUES('device','aaaaaaaaaaaa')")
            when (projection) {
                Projection.MissingFieldDirty -> db.execSQL(
                    "INSERT INTO fields(kind,id,field,value,stamp) " +
                        "VALUES('task','task-1','title','\"Original\"','000000000001-0000-aaaaaaaaaaaa')",
                )
                Projection.ExtraNotNullField -> db.execSQL(
                    "INSERT INTO fields(kind,id,field,value,stamp,dirty,extra) " +
                        "VALUES('task','task-1','title','\"Original\"','000000000001-0000-aaaaaaaaaaaa',0,'seed')",
                )
                else -> db.execSQL(
                    "INSERT INTO fields(kind,id,field,value,stamp,dirty) " +
                        "VALUES('task','task-1','title','\"Original\"','000000000001-0000-aaaaaaaaaaaa',0)",
                )
            }
            val taskColumn = if (projection == Projection.MissingTaskTitle) "name" else "title"
            db.execSQL("INSERT INTO tasks(id,$taskColumn,purged) VALUES('task-1','Original',0)")
            if (projection == Projection.UpdateRefusedByTrigger) {
                // Preparation succeeds; the abort happens only when the UPDATE executes, and only
                // if the register INSERT already set dirty=1 in this transaction. If the INSERT
                // had not executed, the UPDATE would succeed and the test would fail.
                db.execSQL(
                    "CREATE TRIGGER refuse_title BEFORE UPDATE OF title ON tasks " +
                        "WHEN (SELECT dirty FROM fields WHERE kind='task' AND id=NEW.id AND field='title')=1 " +
                        "BEGIN SELECT RAISE(ABORT, 'projection refused'); END",
                )
            }
        }
        dropZeroLengthJournal(file)
    }

    /**
     * Keeps a writer open so the committed WAL frames are genuinely uncheckpointed and the test's
     * later read-only connections are not the last connection. This is a bounded, live WAL: one
     * small transaction, not a multi-megabyte log that Android would truncate on any writable open.
     */
    private fun createLiveWalWriter(file: File, schema: String, derived: String): SQLiteDatabase {
        createDatabase(file, schema, derived)
        val writer = SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        )
        check(writer.enableWriteAheadLogging()) { "fixture could not enable WAL" }
        writer.execSQL("INSERT INTO meta(key,value) VALUES('wal_probe','committed in the wal')")
        writer.execSQL("INSERT INTO tasks(id,title,purged) VALUES('task-2','Wal only',0)")
        writer.execSQL(
            "UPDATE fields SET value='\"Wal title\"' WHERE kind='task' AND id='task-1' AND field='title'",
        )
        check(File(file.path + "-wal").length() > 0) { "fixture WAL is empty" }
        return writer
    }

    /** A valid SQLite header with a malformed b-tree page: SQLite reports SQLITE_CORRUPT on read. */
    private fun corruptTableRoot(file: File, table: String) {
        val root = readOnly(file) { db ->
            db.rawQuery("SELECT rootpage FROM sqlite_master WHERE type='table' AND name=?", arrayOf(table)).use {
                check(it.moveToFirst())
                it.getInt(0)
            }
        }
        val page = pageSize(file)
        RandomAccessFile(file, "rw").use { raf ->
            raf.seek((root - 1L) * page)
            raf.write(ByteArray(page) { 0xA5.toByte() })
        }
    }

    /** The on-disk journal format is the rollback-journal value (1) in the SQLite header. */
    private fun journalHeaderVersion(file: File): Int =
        RandomAccessFile(file, "r").use { raf ->
            val header = ByteArray(20)
            raf.readFully(header)
            header[18].toInt() and 0xff
        }

    /**
     * Hashes every file that holds committed state. A `-shm` wal-index is ephemeral bookkeeping
     * that a read may create, so it is listed separately and never asserted byte-for-byte.
     */
    private fun persistentSnapshot(dir: File): Map<String, String> =
        dir.listFiles().orEmpty()
            .filter { !it.name.endsWith("-shm") }
            .associate { it.name to sha256(it) }

    private fun sidecarsCreatedByRead(dir: File, persistent: Map<String, String>): Set<String> =
        names(dir).filterNot { persistent.containsKey(it) }.toSet()

    /**
     * A read may create ephemeral SQLite bookkeeping: the `-shm` wal-index, or an empty `-wal`
     * when there were no committed frames. Those are not user data; every other new, changed or
     * removed file is a material change.
     */
    private fun materialChanges(dir: File, persistent: Map<String, String>): Set<String> =
        sidecarsCreatedByRead(dir, persistent).filterNot { name ->
            name.endsWith("-shm") || (name.endsWith("-wal") && File(dir, name).length() == 0L)
        }.toSet()

    /**
     * A crash leaves a WAL with committed frames while the main file holds only the last
     * checkpoint. The copy happens while a writer is still alive so the frames are genuinely
     * uncheckpointed; the wal-index of that writer is not copied, so no connection will
     * checkpoint it accidentally.
     */
    private fun crashedWalCopy(live: File, crashed: File) {
        for (name in names(live)) {
            if (name.endsWith("-shm")) continue
            File(live, name).copyTo(File(crashed, name))
        }
    }

    /** A store with only `meta`: the register and projection tables are absent. */
    private fun createMetaOnlyDatabase(file: File, schema: String, derived: String) {
        SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use { db ->
            db.execSQL("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID")
            db.execSQL("INSERT INTO meta(key,value) VALUES('schema_version',?)", arrayOf(schema))
            db.execSQL("INSERT INTO meta(key,value) VALUES('derived_version',?)", arrayOf(derived))
            db.execSQL("INSERT INTO meta(key,value) VALUES('device','aaaaaaaaaaaa')")
        }
        dropZeroLengthJournal(file)
    }

    private fun assertUnsupportedSchemaIsRefusedWithoutTouchingTheFile(schema: String, derived: String) {
        val file = File(temp.newFolder(), "lists.sqlite")
        createDatabase(file, schema, derived)
        val beforeBytes = sha256(file)
        val beforeVersions = versions(file)
        val beforeRegister = titleRegister(file, "task-1")
        val beforeDirectory = snapshot(file.parentFile)
        assertEquals("fixture versions", schema to derived, beforeVersions)
        assertEquals(0, tableCount(file, "android_metadata"))

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin legacy rename", 1uL) }.exceptionOrNull()
        assertTrue("expected a schema refusal, got $error", error is IllegalStateException)

        assertEquals("refusal must keep the database bytes", beforeBytes, sha256(file))
        assertEquals("refusal must keep the directory entries", beforeDirectory, snapshot(file.parentFile))
        assertEquals("refusal must keep the stored versions", beforeVersions, versions(file))
        assertEquals("refusal must keep the title register", beforeRegister, titleRegister(file, "task-1"))
        assertEquals("refusal must not add Android's locale table", 0, tableCount(file, "android_metadata"))

        val message = error?.message.orEmpty()
        assertTrue("refusal must name the supported schema, got: $message", message.startsWith("unsupported data schema"))
        assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=$schema"))
        assertTrue("refusal must report the observed derived version, got: $message", message.contains("derived_version=$derived"))
        assertTrue("refusal must report what is required, got: $message", message.contains("required schema_version=2, derived_version=5"))
        assertTrue("refusal must distinguish the non-WAL scope, got: $message", message.contains("store journal: rollback-journal"))
    }

    @Test
    fun schemaOneDerivedFourIsRefusedWithoutTouchingTheFile() {
        assertUnsupportedSchemaIsRefusedWithoutTouchingTheFile("1", "4")
    }

    // Only the explicit upgrade entrypoint can accept 2/4; rename stays a 2/5 operation.
    @Test
    fun schemaTwoDerivedFourIsRefusedWithoutTouchingTheFile() {
        assertUnsupportedSchemaIsRefusedWithoutTouchingTheFile("2", "4")
    }

    @Test
    fun missingPathIsRefusedWithoutCreatingTheFile() {
        val directory = temp.newFolder()
        val file = File(directory, "absent.sqlite")
        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin missing", 1uL) }.exceptionOrNull()

        val message = error?.message.orEmpty()
        assertTrue("expected an explicit refusal, got $error", error is IllegalStateException)
        assertTrue("refusal must say the database is missing, got: $message", message.contains("database not found"))
        assertTrue("refusal must name the path, got: $message", message.contains(file.path))
        assertFalse("an absent database must not be created", file.exists())
        assertTrue("an absent database must not leave files behind", directory.listFiles().isNullOrEmpty())
    }

    /**
     * A live store is WAL with committed frames that have not been checkpointed. The refusal must
     * not checkpoint, truncate or rewrite the main file or those frames; only the shared-memory
     * wal-index is ephemeral bookkeeping that SQLite may update on a read.
     */
    @Test
    fun unsupportedSchemaInLiveWalIsRefusedWithoutChangingLogicalState() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        val writer = createLiveWalWriter(file, "1", "4")
        try {
            val wal = File(file.path + "-wal")
            val shm = File(file.path + "-shm")
            assertTrue("fixture must have a nonempty live WAL", wal.isFile && wal.length() > 0)
            assertTrue("fixture must have a wal-index", shm.isFile)
            assertEquals("fixture journal mode", "wal", journalMode(file))
            assertEquals("fixture integrity", "ok", integrity(file))
            assertEquals("fixture versions", "1" to "4", versions(file))

            val beforeMain = sha256(file)
            val beforeWal = sha256(wal)
            val beforeDirectory = names(directory)

            val error = runCatching { NativeStore(file).rename("task-1", "Kotlin legacy rename", 1uL) }.exceptionOrNull()
            assertTrue("expected a schema refusal, got $error", error is IllegalStateException)

            assertEquals("refusal must keep the main database bytes", beforeMain, sha256(file))
            assertEquals("refusal must keep the committed uncheckpointed WAL frames", beforeWal, sha256(wal))
            assertEquals("refusal must not add or remove files", beforeDirectory, names(directory))
            assertTrue("the WAL index is ephemeral bookkeeping and must remain", shm.isFile)
            assertEquals("refusal must keep the journal mode", "wal", journalMode(file))
            assertEquals("refusal must keep both tasks", 2, readOnly(file) { db ->
                db.rawQuery("SELECT count(*) FROM tasks", null).use { it.moveToFirst(); it.getInt(0) }
            })
            assertEquals(
                "refusal must keep the uncheckpointed title register",
                "Wal title",
                JSONTokener(titleRegister(file, "task-1").first).nextValue(),
            )
            assertEquals("refusal must keep the uncheckpointed task row", "Wal only", projectTitle(file, "task-2"))
            assertEquals(
                "refusal must keep the uncheckpointed metadata",
                "committed in the wal",
                readOnly(file) { db ->
                    db.rawQuery("SELECT value FROM meta WHERE key='wal_probe'", null).use {
                        it.moveToFirst(); it.getString(0)
                    }
                },
            )
            assertEquals("refusal must keep the versions", "1" to "4", versions(file))
            assertEquals("refusal must keep the integrity", "ok", integrity(file))
            assertEquals("refusal must not add Android's locale table", 0, tableCount(file, "android_metadata"))

            val message = error?.message.orEmpty()
            assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=1"))
            assertTrue("refusal must report the observed derived version, got: $message", message.contains("derived_version=4"))
            assertTrue("refusal must distinguish the WAL scope, got: $message", message.contains("store journal: wal"))
        } finally {
            writer.close()
        }
    }

    /** A damaged valid SQLite file must be reported, never deleted by Android's default handler. */
    @Test
    fun corruptStoreIsRefusedWithoutDeletingIt() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        corruptTableRoot(file, "meta")

        val before = sha256(file)
        val beforeDirectory = names(directory)
        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin corrupt", 1uL) }.exceptionOrNull()

        val message = error?.message.orEmpty()
        assertTrue("expected an explicit damaged-database refusal, got $error", error is IllegalStateException)
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the path, got: $message", message.contains(file.path))
        assertTrue("a damaged database must not be deleted", file.isFile)
        assertEquals("a damaged database must keep its bytes", before, sha256(file))
        assertEquals("a damaged database must not leave files behind", beforeDirectory, names(directory))
    }

    /** A file that is not SQLite at all is refused before any SQLite connection is opened. */
    @Test
    fun malformedStoreIsRefusedWithoutBeingChanged() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        file.writeBytes("x".repeat(120).toByteArray())

        val before = sha256(file)
        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin malformed", 1uL) }.exceptionOrNull()

        val message = error?.message.orEmpty()
        assertTrue("expected an explicit damaged-database refusal, got $error", error is IllegalStateException)
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the path, got: $message", message.contains(file.path))
        assertTrue("a malformed database must not be deleted", file.isFile)
        assertEquals("a malformed database must keep its bytes", before, sha256(file))
        assertEquals("a malformed database must not leave files behind", listOf("lists.sqlite"), names(directory))
    }

    @Test
    fun currentSchemaStillRenamesThroughTheSamePath() {
        val file = File(temp.newFolder(), "lists.sqlite")
        createDatabase(file, "2", "5")
        assertFalse("the fixture must start as a rollback-journal store", journalMode(file) == "wal")
        assertEquals("the fixture must start in the rollback journal format", 1, journalHeaderVersion(file))
        val before = titleRegister(file, "task-1")

        val outcome = NativeStore(file).rename("task-1", "Current title", 1uL)

        assertEquals("a supported write must attest the WAL it reached", Journal.Wal, outcome.journal)
        val after = titleRegister(file, "task-1")
        assertEquals("Current title", JSONTokener(after.first).nextValue())
        assertEquals("000000000001-0001-aaaaaaaaaaaa", after.second)
        assertEquals(1, after.third)
        assertEquals("Current title", projectTitle(file, "task-1"))
        assertEquals(before.third, 0)
        assertEquals("a supported write must not add Android's locale table", 0, tableCount(file, "android_metadata"))
        assertEquals("a supported write keeps the store in WAL", "wal", journalMode(file))
        assertEquals("a supported write must write the WAL header", 2, journalHeaderVersion(file))
        assertEquals("a supported write keeps the store intact", "ok", integrity(file))
    }

    /**
     * A crash can leave the newest schema in committed WAL frames while the main file still holds
     * the previous checkpoint. Refusing must report those frames without checkpointing them.
     */
    @Test
    fun crashedWalWithVersionOnlyInWalIsRefusedWithoutCheckpointing() {
        val live = temp.newFolder()
        val liveFile = File(live, "lists.sqlite")
        createDatabase(liveFile, "2", "5")
        val writer = SQLiteDatabase.openDatabase(
            liveFile.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        )
        check(writer.enableWriteAheadLogging())
        writer.execSQL("UPDATE meta SET value='1' WHERE key='schema_version'")
        writer.execSQL("UPDATE meta SET value='4' WHERE key='derived_version'")
        writer.execSQL("INSERT INTO tasks(id,title,purged) VALUES('task-2','Wal only',0)")
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        try {
            crashedWalCopy(live, directory)
        } finally {
            writer.close()
        }
        assertTrue("the fixture must be a dead WAL, not a live one", !File(file.path + "-shm").exists())
        assertTrue("the fixture must have committed WAL frames", File(file.path + "-wal").length() > 0)
        assertEquals("the fixture header must be WAL", 2, journalHeaderVersion(file))
        val persistent = persistentSnapshot(directory)

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin crash wal", 1uL) }.exceptionOrNull()

        assertTrue("expected a schema refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must report the version from the WAL, got: $message", message.contains("schema_version=1"))
        assertTrue("refusal must report the derived version from the WAL, got: $message", message.contains("derived_version=4"))
        assertTrue("refusal must distinguish the WAL scope, got: $message", message.contains("store journal: wal"))
        assertEquals("refusal must keep the main file and the committed WAL frames", persistent, persistentSnapshot(directory))
        assertTrue("refusal must not truncate the WAL", File(file.path + "-wal").length() > 0)
        assertEquals(
            "only ephemeral SQLite sidecars may appear during the read",
            emptySet<String>(),
            materialChanges(directory, persistent),
        )
        assertEquals("refusal must keep the WAL header", 2, journalHeaderVersion(file))
        assertEquals("refusal must keep the versions that only exist in the WAL", "1" to "4", versions(file))
        assertEquals("refusal must keep the uncheckpointed row", "Wal only", projectTitle(file, "task-2"))
        assertEquals("refusal must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /** The same dead WAL must stay intact on the oldest supported API, where read-only WAL is scarce. */
    @Test
    @Config(sdk = [26])
    fun deadWalOnOldApiIsRefusedWithoutCheckpointing() {
        val live = temp.newFolder()
        val liveFile = File(live, "lists.sqlite")
        createDatabase(liveFile, "2", "5")
        val writer = SQLiteDatabase.openDatabase(
            liveFile.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        )
        check(writer.enableWriteAheadLogging())
        writer.execSQL("UPDATE meta SET value='1' WHERE key='schema_version'")
        writer.execSQL("UPDATE meta SET value='4' WHERE key='derived_version'")
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        try {
            crashedWalCopy(live, directory)
        } finally {
            writer.close()
        }
        val persistent = persistentSnapshot(directory)

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin old api", 1uL) }.exceptionOrNull()

        assertTrue("expected a refusal, got $error", error is IllegalStateException)
        assertEquals("refusal must keep the main file and the committed WAL frames", persistent, persistentSnapshot(directory))
        assertTrue("refusal must not remove the WAL", File(file.path + "-wal").length() > 0)
        assertEquals("refusal must keep the WAL header", 2, journalHeaderVersion(file))
    }

    /**
     * A damaged rollback-journal store whose `meta` page is still readable: validating the
     * register read-only must fail before the writable open can convert the journal to WAL.
     */
    @Test
    fun damagedLegacyStoreIsRefusedBeforeTheJournalIsConverted() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        corruptTableRoot(file, "fields")
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must stay a rollback-journal file", 1, journalHeaderVersion(file))
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin damaged", 1uL) }.exceptionOrNull()

        assertTrue("expected an explicit damaged-database refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the path, got: $message", message.contains(file.path))
        assertEquals("refusal must keep the damaged store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not create a WAL or a wal-index", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
        assertFalse("refusal must not convert the store to WAL", journalMode(file) == "wal")
        assertEquals("refusal must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /** A refused rename of an absent task must not convert a legacy store's journal either. */
    @Test
    fun legacyStoreWithMissingTaskIsRefusedWithoutConvertingTheJournal() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)

        val error = runCatching { NativeStore(file).rename("absent-task", "Kotlin absent", 1uL) }.exceptionOrNull()

        assertTrue("expected a task refusal, got $error", error is IllegalStateException)
        assertEquals("task not found", error?.message)
        assertEquals("refusal must keep the store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not convert the journal", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
    }

    /**
     * Preparing a statement resolves its tables and columns; SQLite evaluates a NOT NULL column the
     * statement does not fill only while it runs. Such a store passes the read-only preflight by
     * construction, so the refusal has to come from the transaction itself. The journal switch must
     * follow the commit, never the writable open: the register insert has already run here when the
     * projection write fails, and the rolled-back transaction cannot undo a converted journal.
     */
    @Test
    fun legacyStoreWithAcceptedPreparationButFailedWriteKeepsTheRollbackJournal() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.ExtraNotNullField)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must start as a rollback-journal store", 1, journalHeaderVersion(file))
        val beforeRegister = titleRegister(file, "task-1")
        val beforeTitle = projectTitle(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin failed write", 1uL) }.exceptionOrNull()

        // This store passes the read-only preflight, so it is opened writable. These assertions
        // cover the logical state and the rollback-journal family; SQLite may still do sidecar
        // housekeeping on an accepted writable open, so directory byte identity is not claimed.
        assertTrue("expected the write-time NOT NULL failure, got $error", error is SQLiteConstraintException)
        assertEquals("a failed write must keep the journal format", 1, journalHeaderVersion(file))
        assertFalse("a failed write must not convert the store to WAL", journalMode(file) == "wal")
        assertTrue("a failed write must not leave a WAL", !File(file.path + "-wal").exists())
        assertTrue("a failed write must not leave a wal-index", !File(file.path + "-shm").exists())
        assertTrue("a failed write must not leave a rollback journal", !File(file.path + "-journal").exists())
        assertEquals("a failed write must roll back the register insert", beforeRegister, titleRegister(file, "task-1"))
        assertEquals("a failed write must keep the projected row", beforeTitle, projectTitle(file, "task-1"))
        assertEquals("a failed write must keep the store intact", "ok", integrity(file))
        assertEquals("a failed write must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /**
     * The refusal follows an INSERT that actually executed: the register row is written first and
     * the projection UPDATE is aborted by a trigger. The rollback must remove that executed insert
     * and leave the DELETE rollback journal with no `-wal`, `-shm` or `-journal` behind.
     */
    @Test
    fun legacyStoreThatExecutedTheRegisterInsertKeepsTheRollbackJournalOnProjectionFailure() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.UpdateRefusedByTrigger)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must start as a rollback-journal store", 1, journalHeaderVersion(file))
        val beforeRegister = titleRegister(file, "task-1")
        val beforeTitle = projectTitle(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin refused projection", 1uL) }.exceptionOrNull()

        // Accepted writable open, then a rollback: logical state and the rollback family are the
        // guarantees; sidecar housekeeping is not asserted byte-for-byte.
        assertTrue("expected the trigger refusal, got $error", error is SQLiteException)
        assertTrue(
            "the refusal must name the executed projection, got: ${error?.message}",
            error?.message?.contains("projection refused") == true,
        )
        assertEquals("a failed projection must keep the journal format", 1, journalHeaderVersion(file))
        assertFalse("a failed projection must not convert the store to WAL", journalMode(file) == "wal")
        assertTrue("a failed projection must not leave a WAL", !File(file.path + "-wal").exists())
        assertTrue("a failed projection must not leave a wal-index", !File(file.path + "-shm").exists())
        assertTrue("a failed projection must not leave a rollback journal", !File(file.path + "-journal").exists())
        assertEquals(
            "a failed projection must roll back the executed register insert",
            beforeRegister,
            titleRegister(file, "task-1"),
        )
        assertEquals("a failed projection must keep the projected row", beforeTitle, projectTitle(file, "task-1"))
        assertEquals("a failed projection must keep the store intact", "ok", integrity(file))
        assertEquals("a failed projection must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /** The same executed-insert refusal on API 26, where the rollback journal is set by PRAGMA. */
    @Test
    @Config(sdk = [26])
    fun legacyStoreThatExecutedTheRegisterInsertKeepsTheRollbackJournalOnApi26() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.UpdateRefusedByTrigger)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must start as a rollback-journal store", 1, journalHeaderVersion(file))
        val beforeRegister = titleRegister(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin refused projection", 1uL) }.exceptionOrNull()

        assertTrue("expected the trigger refusal, got $error", error is SQLiteException)
        assertEquals("a failed projection must keep the journal format", 1, journalHeaderVersion(file))
        assertFalse("a failed projection must not convert the store to WAL", journalMode(file) == "wal")
        assertTrue("a failed projection must not leave a WAL", !File(file.path + "-wal").exists())
        assertTrue("a failed projection must not leave a rollback journal", !File(file.path + "-journal").exists())
        assertEquals(
            "a failed projection must roll back the executed register insert",
            beforeRegister,
            titleRegister(file, "task-1"),
        )
    }

    /**
     * The supported control for the fixture above: the same legacy store with the extra column
     * defaulted accepts the write, and the committed path still ends in WAL, as the storage
     * contract requires. The before/after assertions also show that the fixture starts as a
     * rollback store and the committed store is WAL, so the control distinguishes the two states
     * rather than merely checking one.
     */
    @Test
    fun legacyStoreWithDefaultedExtraColumnConvertsToWalAfterACommittedWrite() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.ExtraDefaultedField)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must start as a rollback-journal store", 1, journalHeaderVersion(file))
        val before = titleRegister(file, "task-1")
        assertEquals("the fixture must start with the original title", "Original", projectTitle(file, "task-1"))

        val outcome = NativeStore(file).rename("task-1", "Kotlin committed write", 1uL)

        assertEquals("a committed write must attest the WAL it reached", Journal.Wal, outcome.journal)
        assertEquals("a committed write must switch the store to WAL", "wal", journalMode(file))
        assertEquals("a committed write must have the WAL header", 2, journalHeaderVersion(file))
        val after = titleRegister(file, "task-1")
        assertEquals(
            "a committed write must advance the register",
            "Kotlin committed write",
            JSONTokener(after.first).nextValue(),
        )
        assertEquals("a committed write must mark the register dirty", 1, after.third)
        assertTrue("the committed register must differ from the fixture", before != after)
        assertEquals("a committed write must update the projected row", "Kotlin committed write", projectTitle(file, "task-1"))
        assertEquals("a committed write must keep the store intact", "ok", integrity(file))
        assertFalse("the converted store must not keep a rollback journal", File(file.path + "-journal").exists())
        assertEquals("a committed write must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /**
     * A switch that never ran is a post-commit condition, not a write rejection. The rows are
     * committed, the store keeps its rollback journal, and the call reports [Journal.Rollback] so
     * a caller cannot mistake it for a refused write and retry it as one.
     */
    @Test
    fun committedWriteWithAnUnverifiedWalSwitchReportsRollback() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        val before = titleRegister(file, "task-1")

        val outcome = NativeStore(file) { /* the post-commit switch deliberately does nothing */ }
            .rename("task-1", "Kotlin committed, still rollback", 1uL)

        assertEquals("a switch that did not run must be reported, not refused", Journal.Rollback, outcome.journal)
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin committed, still rollback", JSONTokener(after.first).nextValue())
        assertEquals("the committed register must be dirty", 1, after.third)
        assertTrue("the committed register must advance", after.second > before.second)
        assertEquals("the committed row must be updated", "Kotlin committed, still rollback", projectTitle(file, "task-1"))
        assertEquals("the committed store must keep the rollback header", 1, journalHeaderVersion(file))
        assertFalse("the committed store must not claim WAL", journalMode(file) == "wal")
        assertTrue("the committed store must not create a WAL", !File(file.path + "-wal").exists())
        assertEquals("the committed store must be intact", "ok", integrity(file))
    }

    /**
     * The same post-commit condition when the switch itself throws: the exception is contained
     * after the commit and cannot turn the durable write into a refusal.
     */
    @Test
    fun committedWriteWhoseWalSwitchThrowsReportsRollback() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        val before = titleRegister(file, "task-1")

        val outcome = NativeStore(file) { throw IllegalStateException("switch failed") }
            .rename("task-1", "Kotlin committed after throw", 1uL)

        assertEquals("a throwing switch must be reported, not refused", Journal.Rollback, outcome.journal)
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin committed after throw", JSONTokener(after.first).nextValue())
        assertEquals("the committed register must be dirty", 1, after.third)
        assertTrue("the committed register must advance", after.second > before.second)
        assertEquals("the committed row must be updated", "Kotlin committed after throw", projectTitle(file, "task-1"))
        assertEquals("the committed store must keep the rollback header", 1, journalHeaderVersion(file))
        assertEquals("the committed store must be intact", "ok", integrity(file))
    }

    /**
     * An unavailable journal readback is not evidence of a rollback journal. The commit has
     * already returned, so the call must report [Journal.Unknown] rather than [Journal.Rollback].
     * The connection is closed inside the post-commit seam to make the observation fail.
     */
    @Test
    fun committedWriteWithAnUnavailableJournalModeReportsUnknown() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")

        val outcome = NativeStore(file) { db -> db.close() }
            .rename("task-1", "Kotlin committed, mode unread", 1uL)

        assertEquals("an unobserved mode must not be reported as a rollback journal", Journal.Unknown, outcome.journal)
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin committed, mode unread", JSONTokener(after.first).nextValue())
        assertEquals("the committed register must be dirty", 1, after.third)
        assertEquals("the committed row must be updated", "Kotlin committed, mode unread", projectTitle(file, "task-1"))
    }

    /**
     * `endTransaction()` throws after the transaction was marked successful: Android may have
     * committed and then failed to release the connection, or the COMMIT itself may have failed.
     * The call must not surface that as an ordinary rejection a caller would retry.
     */
    @Test
    fun commitThatEndsUncertainlyIsNotARefusal() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        val before = titleRegister(file, "task-1")

        val error = runCatching {
            NativeStore(
                file,
                endTransaction = { db ->
                    db.endTransaction()
                    throw IllegalStateException("connection release failed after COMMIT")
                },
            ).rename("task-1", "Kotlin commit unknown", 1uL)
        }.exceptionOrNull()

        assertTrue("a throw after the marker must be a distinct outcome, got $error", error is CommitUnknownException)
        assertTrue(
            "the outcome must tell the caller to verify, got: ${error?.message}",
            error?.message?.contains("verify the stored row") == true,
        )
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin commit unknown", JSONTokener(after.first).nextValue())
        assertEquals("the committed register must be dirty", 1, after.third)
        assertTrue("the committed register must advance", after.second > before.second)
        assertEquals("the committed row must be updated", "Kotlin commit unknown", projectTitle(file, "task-1"))
        assertEquals("the committed store must keep the rollback header", 1, journalHeaderVersion(file))
    }

    /**
     * The close happens after the block returned a confirmed commit. The seam closes for real —
     * the readbacks below need a released connection — and fails only on the writable connection,
     * so the rename actually reaches COMMIT instead of failing in the read-only preflight. A close
     * failure cannot undo that commit, must not be converted into a refusal, and must not be
     * swallowed: it is reported next to the observed journal.
     */
    @Test
    fun closeFailureAfterAConfirmedCommitIsReportedWithTheObservedJournal() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")
        val closedReadOnly = mutableListOf<Boolean>()

        val outcome = NativeStore(
            file,
            closeDatabase = { db ->
                val readOnly = db.isReadOnly
                db.close()
                closedReadOnly += readOnly
                if (!readOnly) throw IllegalStateException("close failed after COMMIT")
            },
        ).rename("task-1", "Kotlin close failure", 1uL)

        assertEquals(
            "the seam must close the read-only preflight and then the writable connection; got $closedReadOnly",
            listOf(true, false),
            closedReadOnly,
        )
        assertEquals("a close failure cannot undo a confirmed commit", Journal.Wal, outcome.journal)
        assertEquals(
            "the close failure must be exposed, not swallowed",
            "close failed after COMMIT",
            outcome.closeFailure?.message,
        )
        assertFalse(
            "a confirmed commit with a close failure must not be an unknown commit",
            outcome.closeFailure is CommitUnknownException,
        )
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin close failure", JSONTokener(after.first).nextValue())
        assertEquals("the committed register must be dirty", 1, after.third)
        assertEquals("the committed row must be updated", "Kotlin close failure", projectTitle(file, "task-1"))
        assertEquals("the committed write must reach WAL", "wal", journalMode(file))
        assertEquals("the committed write must have the WAL header", 2, journalHeaderVersion(file))
        assertEquals("the committed store must be intact", "ok", integrity(file))
    }

    /**
     * A refusal is still a refusal when cleanup fails too: the write error stays primary, the
     * close failure is attached as suppressed, and neither is reclassified as an unknown commit.
     */
    @Test
    fun refusalKeepsThePrimaryErrorAndSuppressesTheCleanupFailure() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.UpdateRefusedByTrigger)
        val before = titleRegister(file, "task-1")

        val error = runCatching {
            NativeStore(
                file,
                closeDatabase = { db ->
                    val readOnly = db.isReadOnly
                    db.close()
                    if (!readOnly) throw IllegalStateException("close failed after refusal")
                },
            ).rename("task-1", "Kotlin refused with cleanup", 1uL)
        }.exceptionOrNull()

        assertTrue("the write error must remain primary, got $error", error is SQLiteException)
        assertFalse("a refusal must not become an unknown commit", error is CommitUnknownException)
        assertTrue(
            "the primary error must still name the executed projection, got: ${error?.message}",
            error?.message?.contains("projection refused") == true,
        )
        val suppressed = error?.suppressed.orEmpty().toList()
        assertEquals("the cleanup failure must be suppressed, not replace the refusal", 1, suppressed.size)
        assertEquals("close failed after refusal", suppressed.singleOrNull()?.message)
        assertEquals("the refusal must be the rollback, not COMMIT", before, titleRegister(file, "task-1"))
        assertEquals("a refusal must keep the projected row", "Original", projectTitle(file, "task-1"))
        assertEquals("a refusal must keep the journal format", 1, journalHeaderVersion(file))
        assertFalse("a refusal must not convert the store to WAL", journalMode(file) == "wal")
    }

    /**
     * An uncertain commit stays [CommitUnknownException] even when cleanup also fails: the close is
     * suppressed on that exception, so neither the commit nor the cleanup is reclassified as a
     * refusal or as a confirmed outcome.
     */
    @Test
    fun unknownCommitStaysDistinctWhenCleanupAlsoFails() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5")

        val error = runCatching {
            NativeStore(
                file,
                endTransaction = { db ->
                    db.endTransaction()
                    throw IllegalStateException("connection release failed after COMMIT")
                },
                closeDatabase = { db ->
                    val readOnly = db.isReadOnly
                    db.close()
                    if (!readOnly) throw IllegalStateException("close failed after unknown commit")
                },
            ).rename("task-1", "Kotlin unknown with cleanup", 1uL)
        }.exceptionOrNull()

        assertTrue("an uncertain commit must stay distinct, got $error", error is CommitUnknownException)
        assertTrue(
            "the uncertain commit must still tell the caller to verify, got: ${error?.message}",
            error?.message?.contains("verify the stored row") == true,
        )
        val suppressed = error?.suppressed.orEmpty().toList()
        assertEquals("the cleanup failure must be suppressed on the unknown commit", 1, suppressed.size)
        assertEquals("close failed after unknown commit", suppressed.singleOrNull()?.message)
        val after = titleRegister(file, "task-1")
        assertEquals("Kotlin unknown with cleanup", JSONTokener(after.first).nextValue())
        assertEquals(
            "the committed row must be updated",
            "Kotlin unknown with cleanup",
            projectTitle(file, "task-1"),
        )
    }

    /** A WAL store takes the same accepted-then-failed write without a journal switch or data change. */
    @Test
    fun walStoreWithAcceptedPreparationButFailedWriteStaysInWal() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.ExtraNotNullField)
        SQLiteDatabase.openDatabase(
            file.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING or
                SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use { }
        assertEquals("the fixture must be WAL", "wal", journalMode(file))
        assertEquals("the fixture must have the WAL header", 2, journalHeaderVersion(file))
        val persistent = persistentSnapshot(directory)
        val beforeRegister = titleRegister(file, "task-1")
        val beforeTitle = projectTitle(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin wal failure", 1uL) }.exceptionOrNull()

        // The writable open of a WAL store is accepted and may checkpoint or touch ephemeral
        // sidecars; this asserts logical rollback and the WAL family, not byte identity.
        assertTrue("expected the write-time NOT NULL failure, got $error", error is SQLiteConstraintException)
        assertEquals("a failed write must keep the WAL header", 2, journalHeaderVersion(file))
        assertEquals("a failed write must keep the journal mode", "wal", journalMode(file))
        assertEquals(
            "a failed write must not leave a rollback journal",
            emptySet<String>(),
            names(directory).filter { it.endsWith("-journal") }.toSet(),
        )
        assertEquals("a failed write must roll back the register insert", beforeRegister, titleRegister(file, "task-1"))
        assertEquals("a failed write must keep the projected row", beforeTitle, projectTitle(file, "task-1"))
        assertEquals("a failed write must keep the store intact", "ok", integrity(file))
        assertEquals("a failed write must not add Android's locale table", 0, tableCount(file, "android_metadata"))
        assertEquals(
            "a failed write must not add material files",
            emptySet<String>(),
            materialChanges(directory, persistent),
        )
    }

    /**
     * The version tags alone are not the shape: a store can report `2/5` while its derived table
     * does not have the column the rename writes. The projection is checked on the read-only
     * connection before the writable open, so the journal is not converted just to discover it.
     */
    @Test
    fun legacyStoreWithIncompatibleTaskProjectionIsRefusedBeforeTheJournalIsConverted() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.MissingTaskTitle)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must stay a rollback-journal file", 1, journalHeaderVersion(file))
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)
        val beforeRegister = titleRegister(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin projection", 1uL) }.exceptionOrNull()

        assertTrue("expected an explicit refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the incompatible write target, got: $message", message.contains("write target"))
        assertTrue("refusal must name the missing column, got: $message", message.contains("title"))
        assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=2"))
        assertTrue("refusal must report the observed derived version, got: $message", message.contains("derived_version=5"))
        assertEquals("refusal must keep the store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not create a WAL or a wal-index", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
        assertFalse("refusal must not convert the store to WAL", journalMode(file) == "wal")
        assertEquals("refusal must not change the register", beforeRegister, titleRegister(file, "task-1"))
        assertEquals("refusal must not add Android's locale table", 0, tableCount(file, "android_metadata"))
    }

    /**
     * The same gate covers the register write statement: a `2/5` store whose `fields` table lacks
     * a column of the insert must be refused before the journal is converted, not after.
     */
    @Test
    fun legacyStoreWithIncompatibleRegisterProjectionIsRefusedBeforeTheJournalIsConverted() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createDatabase(file, "2", "5", Projection.MissingFieldDirty)
        assertFalse("the fixture must not be WAL", journalMode(file) == "wal")
        assertEquals("the fixture must stay a rollback-journal file", 1, journalHeaderVersion(file))
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)
        val beforeRegister = titleValue(file, "task-1")

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin register", 1uL) }.exceptionOrNull()

        assertTrue("expected an explicit refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the incompatible write target, got: $message", message.contains("write target"))
        assertTrue("refusal must name the missing column, got: $message", message.contains("dirty"))
        assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=2"))
        assertEquals("refusal must keep the store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not create a WAL or a wal-index", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
        assertFalse("refusal must not convert the store to WAL", journalMode(file) == "wal")
        assertEquals("refusal must not change the register", beforeRegister, titleValue(file, "task-1"))
    }

    /**
     * Absent register tables must be reported with the versions that are readable, not as a raw
     * `no such table` error after the journal has already been converted.
     */
    @Test
    fun legacyMetaWithoutRegisterReportsVersionsBeforeRegisterAccess() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createMetaOnlyDatabase(file, "2", "5")
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin no fields", 1uL) }.exceptionOrNull()

        assertTrue("expected an explicit refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must say the database is damaged, got: $message", message.contains("damaged database"))
        assertTrue("refusal must name the missing register, got: $message", message.contains("fields"))
        assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=2"))
        assertTrue("refusal must report the observed derived version, got: $message", message.contains("derived_version=5"))
        assertFalse("refusal must not leak a raw SQLite error", message.contains("no such table"))
        assertEquals("refusal must keep the store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not convert the journal", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
    }

    /** A readable but unsupported legacy store without register tables reports its versions first. */
    @Test
    fun legacyMetaWithoutRegisterStillReportsUnsupportedVersions() {
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        createMetaOnlyDatabase(file, "1", "4")
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)

        val error = runCatching { NativeStore(file).rename("task-1", "Kotlin legacy", 1uL) }.exceptionOrNull()

        assertTrue("expected a schema refusal, got $error", error is IllegalStateException)
        val message = error?.message.orEmpty()
        assertTrue("refusal must name the supported schema, got: $message", message.startsWith("unsupported data schema"))
        assertTrue("refusal must report the observed schema, got: $message", message.contains("schema_version=1"))
        assertTrue("refusal must report the observed derived version, got: $message", message.contains("derived_version=4"))
        assertFalse("refusal must not reach the missing register", message.contains("no such table"))
        assertEquals("refusal must keep the store's bytes", persistent, persistentSnapshot(directory))
        assertEquals("refusal must not convert the journal", beforeNames, names(directory))
        assertEquals("refusal must not rewrite the journal header", 1, journalHeaderVersion(file))
    }

    /**
     * When the read-only validation itself cannot run (here: a WAL store in a directory where the
     * wal-index cannot be created), the store must be refused instead of opened writable, which
     * would recover and checkpoint it. No schema support is claimed in that diagnostic.
     */
    @Test
    fun unreadableWalIsRefusedInsteadOfOpenedWritable() {
        val live = temp.newFolder()
        val liveFile = File(live, "lists.sqlite")
        createDatabase(liveFile, "2", "5")
        val writer = SQLiteDatabase.openDatabase(
            liveFile.path,
            null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        )
        check(writer.enableWriteAheadLogging())
        writer.execSQL("INSERT INTO tasks(id,title,purged) VALUES('task-2','Wal only',0)")
        val directory = temp.newFolder()
        val file = File(directory, "lists.sqlite")
        try {
            crashedWalCopy(live, directory)
        } finally {
            writer.close()
        }
        assertTrue("the fixture must not have a wal-index", !File(file.path + "-shm").exists())
        val persistent = persistentSnapshot(directory)
        val beforeNames = names(directory)
        check(directory.setWritable(false)) { "fixture directory must become read-only" }
        try {
            val error = runCatching { NativeStore(file).rename("task-1", "Kotlin unreadable", 1uL) }.exceptionOrNull()

            assertTrue("expected an explicit refusal, got $error", error is IllegalStateException)
            val message = error?.message.orEmpty()
            assertTrue("refusal must say read-only validation failed, got: $message", message.contains("read-only validation"))
            assertTrue("refusal must say it refuses to modify, got: $message", message.contains("refusing to modify it"))
            assertFalse("refusal must not guess the schema, got: $message", message.contains("unsupported data schema"))
            assertFalse("refusal must not attempt a writable open, got: $message", message.contains("read/write"))
            assertEquals("refusal must keep every persistent file", persistent, persistentSnapshot(directory))
            assertEquals("refusal must not add or remove files", beforeNames, names(directory))
            assertEquals("refusal must keep the WAL header", 2, journalHeaderVersion(file))
        } finally {
            directory.setWritable(true)
        }
    }
}
