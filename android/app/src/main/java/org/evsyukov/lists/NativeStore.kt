package org.evsyukov.lists

import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteCantOpenDatabaseException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteReadOnlyDatabaseException
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import java.nio.ByteBuffer
import java.nio.charset.Charset

/**
 * The minimum operational contract is a single-owner, app-private store path: no other process
 * replaces the file while it is read. A path is not a portable atomic handle, so a process that can
 * already write the private directory and swap the path between two opens is outside this contract;
 * it can also modify the store directly. Within the contract the read side and the exact write
 * statements are validated on a read-only connection first, then validated again on the writable
 * connection before any data write. A legacy rollback-journal store is written in the rollback
 * journal and moved to WAL only after the commit, so a refused write cannot change its journal
 * format. The rollback journal is requested explicitly, because Android 9+ can otherwise enable
 * Compatibility WAL while opening a database whose flags do not ask for WAL. No SQLite file is
 * deleted when it is damaged.
 *
 * Outcomes remain distinct. A refusal throws before the transaction is marked successful; no row is
 * committed. A throw from `endTransaction()` after that marker is [CommitUnknownException]: Android
 * cannot say whether COMMIT was applied, so the call must be verified, not retried as a refusal. A
 * returned [StoreWriteOutcome] is a confirmed commit: [StoreWriteOutcome.journal] reports the mode read back
 * from the store ([Journal.Unknown] when it could not be attested), and [StoreWriteOutcome.closeFailure]
 * reports a failure to close the connection after that commit without turning it into a refusal.
 *
 * A store refused before the writable open is never opened writable: its committed state is
 * unchanged, although the read-only preflight may create ephemeral SQLite bookkeeping. A store that
 * passes the preflight is opened writable, and SQLite may perform its own housekeeping on that open
 * (recover a hot journal, checkpoint a WAL, set the requested rollback mode, leave an empty
 * `-journal`). A later rollback preserves the logical rows and register, not necessarily every byte
 * or file mode of the directory.
 */
internal class NativeStore(
    private val file: File,
    // Seams for deterministic failure classification only. Production ends the transaction and
    // closes the database through SQLiteDatabase itself; a test can make either step fail after a
    // confirmed commit without a real disk, lock or connection-pool failure.
    private val endTransaction: (SQLiteDatabase) -> Unit = { db -> db.endTransaction() },
    private val closeDatabase: (SQLiteDatabase) -> Unit = { db -> db.close() },
    // A seam for the post-commit switch only. Production ignores the return value of
    // enableWriteAheadLogging(): it reports configuration, not the journal mode of the file, so
    // every commit is attested with PRAGMA journal_mode instead. A test can leave the switch out
    // or make it throw.
    private val switchToWal: (SQLiteDatabase) -> Unit = { db -> db.enableWriteAheadLogging() },
) {
    /**
     * Renames a live task.
     *
     * A refusal throws before the transaction is marked successful: no row is committed and the
     * logical store is unchanged. A write whose commit cannot be classified throws
     * [CommitUnknownException], which is not a refusal and must not be retried as one. The returned
     * [StoreWriteOutcome] describes a confirmed commit: [Journal.Wal] and [Journal.Rollback] are
     * observed modes, and [Journal.Unknown] means the rows are durable but the mode could not be
     * observed. A non-null [StoreWriteOutcome.closeFailure] means the commit was confirmed and the
     * connection then failed to close; the rows are durable and the call is still not a refusal.
     */
    fun rename(id: String, title: String, now: ULong): StoreWriteOutcome {
        // Match Rust's Unicode White_Space rather than Java's additional control separators.
        val trimmed = title.trim { (it.isWhitespace() && it !in '\u001c'..'\u001f') || it == '\u0085' }
        require(id.isNotEmpty() && id.toByteArray().size <= 200 && trimmed.isNotEmpty()) { "invalid task id or title" }
        val format = storeFormat()
        validateReadOnly(format) { db ->
            val checked = validatedFacts(db, format)
            checkClock(checked.device, checked.last)
            checkTarget(db, id)
        }
        return write(format, "rename", "the stored row") { db ->
            // The preflight cannot be held across the second open; refuse again before writing.
            val checked = validatedFacts(db, format)
            checkClock(checked.device, checked.last)
            val stamp = LogicalClock(checked.device, checked.last).tick(now)
            check(LogicalClock.valid(stamp)) { "clock exceeds the stamp range" }
            // The SQLite shipped on Android 8 predates UPSERT; a register has no dependent rows.
            db.execSQL(INSERT_FIELD, arrayOf(id, JSONObject.quote(trimmed), stamp))
            val count =
                db.compileStatement(UPDATE_TASK).use { statement ->
                    statement.bindString(1, trimmed)
                    statement.bindString(2, id)
                    statement.executeUpdateDelete()
                }
            check(count == 1) { "task not found" }
        }
    }

    /**
     * Rebuilds only derived v4 on schema 2; returns null after a read-only check of 2/5.
     * No backup is needed (R92): the registers are unchanged. Commit/close outcomes are the
     * same as for [rename]; on an unknown commit, read the stored derived version before retrying.
     */
    fun upgradeDerived(): StoreWriteOutcome? {
        val format = storeFormat()
        val derived = validateReadOnly(format, allowUpgrade = true) { db -> checkRebuildSource(db, format) }
        if (derived == "5") return null
        return write(format, "derived rebuild", "derived_version") { db ->
            check(checkRebuildSource(db, format) == derived) { "database version changed during derived upgrade" }
            rebuildDerived(db)
        }
    }

    /** Opens the current projection read-only. Unlike mutation admission, this needs no write target or clock. */
    internal fun <T> readCurrentProjection(block: (SQLiteDatabase) -> T): T {
        val format = storeFormat()
        return validateReadOnly(format) { db ->
            val (schema, derived) = readVersions(db)
            checkSupported(schema, derived, format)
            block(db)
        }
    }

    private fun storeFormat(): Format {
        check(file.isFile) { "database not found: ${file.path}" }
        return readFormat()
    }

    private fun write(
        format: Format,
        operation: String,
        readback: String,
        block: (SQLiteDatabase) -> Unit,
    ): StoreWriteOutcome {
        // The read-only preflight does not hold the store across the writable open.
        check(readFormat() == format) {
            "database changed between validation and write: ${file.path}; refusing to modify it"
        }
        return openWritable(format) { db ->
            db.beginTransactionNonExclusive()
            try {
                block(db)
                db.setTransactionSuccessful()
            } catch (error: Throwable) {
                // The marker is not set, so this is a true refusal: endTransaction() requests a
                // rollback. A failure while rolling back is attached to the refusal; no COMMIT was
                // requested, so the exception still means "not committed", not "unknown".
                try {
                    endTransaction(db)
                } catch (cleanup: Throwable) {
                    error.addSuppressed(cleanup)
                }
                throw error
            }
            try {
                endTransaction(db)
            } catch (error: RuntimeException) {
                // The marker was set. Android exposes no property that says whether COMMIT was
                // applied: endTransaction() can throw from the COMMIT itself or from releasing the
                // connection after a successful COMMIT. Reporting a refusal here would invite a
                // retry of a write that may already be durable.
                throw CommitUnknownException(file.path, operation, readback, error)
            }
            // Reached only after endTransaction() returned: COMMIT completed. The journal switch is
            // a postcondition of the successful write, not part of the transaction; a failure there
            // cannot undo the rows. The result distinguishes an observed WAL/rollback journal from a
            // journal that could not be observed ([Journal.Unknown]) and is never a refusal. A
            // close failure after this return is carried separately in [StoreWriteOutcome.closeFailure].
            committedJournal(db, format)
        }
    }

    /**
     * Opens the writable connection in a journal mode that is explicit rather than a platform
     * default.
     *
     * A WAL store asks for [SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING]. A legacy store must not,
     * because a rolled-back transaction cannot undo a conversion performed while opening.
     *
     * Leaving the WAL flag off is not enough on Android 9 (API 28): its `SQLiteConnection` applies
     * Compatibility WAL when neither the flag nor a journal mode is set
     * (android-9.0.0_r61, `SQLiteDatabase.useCompatibilityWal()`, with
     * `db_compatibility_wal_supported=true`). Android 10+ keeps the legacy variant of that path
     * (android-14.0.0_r1, `SQLiteDatabaseConfiguration.isLegacyCompatibilityWalEnabled()`), so the
     * absence of the flag is never proof. The hidden `DISABLE_COMPATIBILITY_WAL` flag is not used.
     *
     * This is the boundary between a read-only rejection and an accepted writable open. A store
     * refused by [validateReadOnly] is never opened here. Once this function opens the database,
     * SQLite may perform its own housekeeping before the transaction (recover a hot journal,
     * checkpoint a WAL, normalize the journal mode, leave a sidecar). If the block then rolls back,
     * the logical rows and register are preserved; byte or file-mode identity of the directory is
     * not promised.
     *
     * A confirmed commit is returned even when closing the writable connection fails: that failure
     * cannot undo the rows and is carried separately in [StoreWriteOutcome.closeFailure], not turned
     * into a refusal or an unknown commit.
     */
    private fun openWritable(format: Format, block: (SQLiteDatabase) -> Journal): StoreWriteOutcome =
        when {
            format == Format.Wal -> openCommitted({ openDatabase(WAL_FLAGS) }, block)
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> openLegacyExplicit(block)
            else -> openCommitted({ openDatabase(LEGACY_FLAGS) }) { db ->
                requireDeleteJournal(db)
                block(db)
            }
        }

    /**
     * API 28+ path. `OpenParams.Builder.setJournalMode` is public from Android 9 and is copied
     * into the connection configuration before the first connection is opened, so asking for
     * DELETE there excludes Compatibility WAL before the writable open rather than undoing its
     * conversion afterwards.
     *
     * DELETE is a rollback journal (header byte 18 stays 1). It is also the rollback mode that
     * removes the journal file after a rolled-back transaction; the platform default, TRUNCATE
     * (android-9.0.0_r61 config `db_default_journal_mode`), leaves a zero-length `-journal`
     * behind. The literal is used because the public `JOURNAL_MODE_*` constants postdate API 28.
     */
    private fun openLegacyExplicit(block: (SQLiteDatabase) -> Journal): StoreWriteOutcome {
        // openWritable only calls this on the API 28+ path; the check also satisfies lint.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            throw IllegalStateException("OpenParams journal mode requires API 28")
        }
        return openCommitted(
            { LegacyOpen.open(file, LEGACY_FLAGS, LEGACY_JOURNAL_MODE, nonDestructive) },
        ) { db ->
            requireDeleteJournal(db)
            block(db)
        }
    }

    /**
     * Sets and attests the rollback journal on the writable connection before the transaction.
     *
     * On API 26/27 there is no `OpenParams` journal mode. Their `SQLiteConnection` sets only the
     * platform default rollback mode and has no Compatibility-WAL branch
     * (android-8.0.0_r36 and android-8.1.0_r81, `setWalModeFromConfiguration`), so this PRAGMA is
     * the explicit control there and still runs before any write. A non-WAL Android connection
     * pool holds one connection, so the PRAGMA applies to the connection the transaction uses.
     * On API 28+ it re-attests what `OpenParams` requested. An empty `-journal` left by a TRUNCATE
     * connection holds no pages; this call does not remove it, and a subsequent rolled-back
     * transaction in DELETE mode may.
     */
    private fun requireDeleteJournal(db: SQLiteDatabase) {
        val mode = try {
            db.rawQuery("PRAGMA journal_mode=$LEGACY_JOURNAL_MODE", null).use { row ->
                if (row.moveToFirst()) row.getString(0) else null
            }
        } catch (error: SQLiteException) {
            throw IllegalStateException(
                "cannot set the rollback journal for ${file.path}; refusing to write: " +
                    (error.message ?: error.javaClass.simpleName),
                error,
            )
        }
        check(mode.equals(LEGACY_JOURNAL_MODE, ignoreCase = true)) {
            "database journal mode is $mode, not $LEGACY_JOURNAL_MODE; refusing to write: ${file.path}"
        }
    }

    /**
     * Called after a commit. For a legacy store the rows are already durable; the WAL switch is
     * the storage contract's postcondition, not part of the write. A switch that throws is
     * contained, and the actual journal mode is read back because a boolean from
     * `enableWriteAheadLogging()` does not attest it.
     *
     * The readback has three outcomes, not two. A mode that cannot be read (the query throws or
     * returns no row) is [Journal.Unknown], never [Journal.Rollback]: an unavailable observation
     * is not evidence that the store is in a rollback journal.
     */
    private fun committedJournal(db: SQLiteDatabase, format: Format): Journal {
        if (format == Format.Legacy) {
            try {
                switchToWal(db)
            } catch (_: RuntimeException) {
                // The commit stands; the readback below decides what can be attested.
            }
        }
        val mode = try {
            db.rawQuery("PRAGMA journal_mode", null).use { row ->
                if (row.moveToFirst()) row.getString(0) else null
            }
        } catch (_: RuntimeException) {
            // A closed or failed connection is an unobserved mode, not a rollback journal.
            null
        }
        return journalOf(mode)
    }

    /** Confirmed modes only; anything else is unattested, including an absent readback. */
    private fun journalOf(mode: String?): Journal = when {
        mode == null -> Journal.Unknown
        mode.equals("wal", ignoreCase = true) -> Journal.Wal
        mode.lowercase() in ROLLBACK_JOURNAL_MODES -> Journal.Rollback
        else -> Journal.Unknown
    }

    private enum class Format(val label: String) {
        Wal("wal"),
        Legacy("rollback-journal"),
    }

    private data class Facts(val schema: String, val derived: String, val device: String, val last: String)

    /** Reads the 100-byte SQLite header without opening the database. */
    private fun readFormat(): Format {
        val header = file.inputStream().use { input ->
            val buffer = ByteArray(100)
            var offset = 0
            while (offset < buffer.size) {
                val read = input.read(buffer, offset, buffer.size - offset)
                if (read < 0) break
                offset += read
            }
            buffer.copyOf(offset)
        }
        if (header.size < 100) throw damaged("truncated header")
        if (!header.copyOfRange(0, 16).contentEquals(SQLITE_MAGIC)) throw damaged("not a SQLite database")
        val writeVersion = header[18].toInt() and 0xff
        val readVersion = header[19].toInt() and 0xff
        if (writeVersion != readVersion || writeVersion !in 1..2) throw damaged("invalid file format version")
        return if (writeVersion == 2) Format.Wal else Format.Legacy
    }

    private fun damaged(reason: String): IllegalStateException =
        IllegalStateException("damaged database: ${file.path}; refusing to modify it ($reason)")

    /**
     * Android's default error handler deletes a database it judges corrupt. A refusal must surface
     * the damage instead; the handler throws before the default delete path can run.
     */
    private val nonDestructive = object : DatabaseErrorHandler {
        override fun onCorruption(dbObj: SQLiteDatabase) =
            throw SQLiteDatabaseCorruptException("damaged database at ${dbObj.path}; refusing to delete it")
    }

    /** A read-only open: its close failure is a failure of this call, not a hidden condition. */
    private fun <T> open(flags: Int, block: (SQLiteDatabase) -> T): T =
        open({ openDatabase(flags) }, block)

    private fun openDatabase(flags: Int): SQLiteDatabase =
        SQLiteDatabase.openDatabase(file.path, null, flags, nonDestructive)

    /**
     * Opens with an explicit lifecycle so that a close failure is not confused with a write
     * failure. If [block] throws, the exception is preserved and a close failure is attached as
     * suppressed. If [block] returns, a close failure is thrown here: the read-only validation has
     * no committed outcome to protect.
     */
    private fun <T> open(
        factory: () -> SQLiteDatabase,
        block: (SQLiteDatabase) -> T,
    ): T {
        val (result, closeFailure) = openWithLifecycle(factory, block)
        closeFailure?.let { throw it }
        return result
    }

    /**
     * A writable open whose block returns a confirmed commit. A close failure is reported next to
     * that commit instead of being swallowed or replacing it: the rows are already durable, so the
     * caller must see both the observed journal and the failed cleanup.
     */
    private fun openCommitted(
        factory: () -> SQLiteDatabase,
        block: (SQLiteDatabase) -> Journal,
    ): StoreWriteOutcome {
        val (journal, closeFailure) = openWithLifecycle(factory, block)
        return StoreWriteOutcome(journal, closeFailure)
    }

    /**
     * Runs the block and reports a close failure separately. A block failure is the primary error
     * and keeps a cleanup failure as suppressed; the close then belongs to that failure, not to a
     * commit that the block never returned.
     */
    private fun <T> openWithLifecycle(
        factory: () -> SQLiteDatabase,
        block: (SQLiteDatabase) -> T,
    ): Pair<T, Throwable?> {
        val db = try {
            factory()
        } catch (error: SQLiteDatabaseCorruptException) {
            throw damaged(error)
        }
        val result = try {
            block(db)
        } catch (error: Throwable) {
            closeAfterFailure(db, error)
            if (error is SQLiteDatabaseCorruptException) throw damaged(error)
            throw error
        }
        val closeFailure = try {
            closeDatabase(db)
            null
        } catch (error: RuntimeException) {
            error
        }
        return result to closeFailure
    }

    private fun closeAfterFailure(db: SQLiteDatabase, error: Throwable) {
        try {
            closeDatabase(db)
        } catch (cleanup: Throwable) {
            error.addSuppressed(cleanup)
        }
    }

    private fun damaged(error: SQLiteDatabaseCorruptException): IllegalStateException =
        IllegalStateException(
            "damaged database: ${file.path}; refusing to modify it: ${error.message}",
            error,
        )

    /**
     * Performs preflight on a read-only connection. SQLite before 3.22 (Android 8) cannot read a WAL store read-only, and a crashed
     * WAL may still need the writable connection. In both cases the store is refused rather than
     * opened writable: a writable open recovers and checkpoints it before the schema is known to
     * be supported. This is reported as an unvalidated store, not as an unsupported schema, so no
     * device support is claimed for the read-only gate that could not run.
     */
    private fun <T> validateReadOnly(
        format: Format,
        allowUpgrade: Boolean = false,
        block: (SQLiteDatabase) -> T,
    ): T =
        try {
            open(SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS, block)
        } catch (error: SQLiteCantOpenDatabaseException) {
            throw unvalidated(format, error, allowUpgrade)
        } catch (error: SQLiteReadOnlyDatabaseException) {
            throw unvalidated(format, error, allowUpgrade)
        } catch (error: SQLiteException) {
            // Never fall back to a writable open because the schema could not be validated.
            throw unvalidated(format, error, allowUpgrade)
        }

    private fun unvalidated(format: Format, error: SQLiteException, allowUpgrade: Boolean): IllegalStateException =
        IllegalStateException(
            "unvalidated database: ${file.path}; refusing to modify it " +
                "(read-only validation failed for the ${format.label} store: " +
                "${error.message ?: error.javaClass.simpleName}; " +
                "${requiredVersions(allowUpgrade)})",
            error,
        )

    /** Reads versions with a separate statement, so diagnostics survive an absent register table. */
    private fun validatedFacts(db: SQLiteDatabase, format: Format): Facts {
        val (schema, derived) = readVersions(db)
        checkSupported(schema, derived, format)
        requireRegisterTables(db, schema, derived)
        // The version tags are a claim; preparing the exact write statements checks the shape they
        // rely on, so `2/5` cannot authorize a write into a different projection.
        checkWriteTarget(db, schema, derived, format)
        val (device, last) = readRegister(db)
        return Facts(schema, derived, device, last)
    }

    private fun checkRebuildSource(db: SQLiteDatabase, format: Format): String {
        val (schema, derived) = readVersions(db)
        checkSupported(schema, derived, format, allowUpgrade = true)
        requireRegisterTables(db, schema, derived)
        for ((table, columns) in DERIVED_COLUMNS + PERSISTENT_COLUMNS) {
            if (!tableExists(db, table)) throw damaged("missing $table in schema $schema/$derived")
            try {
                db.compileStatement("SELECT $columns FROM $table LIMIT 0").use { }
            } catch (error: SQLiteException) {
                throw damaged("incompatible $table in schema $schema/$derived: ${error.message}")
            }
        }
        if (derived == "4") {
            checkDerivedVersionTarget(db)
            // Updating the version and invalidating the cache may not invoke user-supplied writes.
            db.rawQuery(
                "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name COLLATE NOCASE IN ('meta','blobs_uploaded')",
                null,
            ).use { if (it.moveToFirst()) throw damaged("unexpected trigger on a rebuild write target") }
            if (db.isReadOnly) {
                db.rawQuery("PRAGMA quick_check(1)", null).use {
                    if (!it.moveToFirst() || it.getString(0) != "ok") throw damaged("SQLite quick check failed")
                }
            }
        }
        val (device, last) = readRegister(db)
        checkClock(device, last)
        return derived
    }

    private fun checkDerivedVersionTarget(db: SQLiteDatabase) {
        // table_info is available on Android 8 SQLite; unlike SELECT, it excludes generated/hidden columns.
        val ordinaryValue = db.rawQuery("PRAGMA main.table_info('meta')", null).use { row ->
            while (row.moveToNext()) {
                if (row.getString(1).equals("value", ignoreCase = true)) return@use true
            }
            false
        }
        if (!ordinaryValue) throw damaged("meta.value is not an ordinary column")
        try {
            db.compileStatement(UPDATE_DERIVED_VERSION).use { }
        } catch (error: SQLiteException) {
            throw damaged("meta.value is not a writable version target: ${error.message}")
        }
    }

    /** Rust db::migrate / settle: all five projections, the S48 cache, then the version. */
    private fun rebuildDerived(db: SQLiteDatabase) {
        for (table in DERIVED_COLUMNS.keys) db.execSQL("DROP TABLE $table")
        for (sql in DERIVED_SCHEMA.split(';')) {
            if (sql.isNotBlank()) db.execSQL(sql.trim())
        }
        db.execSQL("INSERT INTO lists (id) VALUES ('inbox')")
        val encoding = db.rawQuery("PRAGMA encoding", null).use {
            check(it.moveToFirst())
            Charset.forName(it.getString(0))
        }
        db.rawQuery(
            "SELECT kind,id,field,stamp,typeof(value),length(CAST(value AS BLOB))," +
                "substr(CAST(value AS BLOB),1,$REGISTER_CHUNK_BYTES) FROM fields " +
                "WHERE kind IN ('list','task','attachment','filter','blob') ORDER BY kind,id,field",
            null,
        ).use { cursor ->
            var entity: Pair<String, String>? = null
            val registers = DerivedRegisters()
            while (cursor.moveToNext()) {
                val next = cursor.getString(0) to cursor.getString(1)
                if (next != entity) {
                    entity?.let { (kind, id) -> materialize(db, kind, id, registers) }
                    registers.values.clear()
                    entity = next
                }
                if (next.first == "blob") continue // Rust uses only the blob ID.
                val field = cursor.getString(2)
                if (cursor.getString(4) != "text") throw damaged("field register value is not TEXT")
                val size = cursor.getInt(5)
                val value = if (size == 0) {
                    "" // SQLite may return NULL for substr() of a zero-byte BLOB.
                } else {
                    val first = cursor.getBlob(6)
                    val bytes = if (size == first.size) first else readRegisterBytes(db, next, field, size, first)
                    encoding.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
                }
                registers.values[field] = value to cursor.getString(3)
            }
            entity?.let { (kind, id) -> materialize(db, kind, id, registers) }
        }
        rebuildEffectiveTree(db)
        db.compileStatement(UPDATE_DERIVED_VERSION).use {
            check(it.executeUpdateDelete() == 1) { "derived version did not advance" }
        }
    }

    private fun readRegisterBytes(
        db: SQLiteDatabase,
        entity: Pair<String, String>,
        field: String,
        size: Int,
        first: ByteArray,
    ): ByteArray {
        // Slice bytes, not SQLite TEXT characters (which stop at NUL). Decode only after joining
        // so a UTF-8 sequence or UTF-16 surrogate pair can cross a CursorWindow chunk boundary.
        val bytes = first.copyOf(size)
        for (offset in first.size until size step REGISTER_CHUNK_BYTES) {
            db.rawQuery(
                "SELECT substr(CAST(value AS BLOB),?,$REGISTER_CHUNK_BYTES) FROM fields WHERE kind=? AND id=? AND field=?",
                arrayOf((offset + 1).toString(), entity.first, entity.second, field),
            ).use { row ->
                check(row.moveToFirst())
                val chunk = row.getBlob(0)
                check(chunk.size == minOf(REGISTER_CHUNK_BYTES, size - offset))
                chunk.copyInto(bytes, offset)
            }
        }
        return bytes
    }

    private fun materialize(db: SQLiteDatabase, kind: String, id: String, r: DerivedRegisters) {
        fun insert(table: String, vararg values: Any?) {
            val columns = DERIVED_COLUMNS.getValue(table)
            val bindings = values.joinToString(",") { "?" }
            val args = values.map { if (it is Boolean) if (it) 1L else 0L else it }.toTypedArray()
            db.execSQL("INSERT OR REPLACE INTO $table ($columns) VALUES ($bindings)", args)
        }
        when (kind) {
            "list" -> insert(
                "lists", id, r.text("name").orEmpty(), r.text("color").orEmpty(), r.text("icon").orEmpty(),
                r.text("sort") ?: "manual", r.flag("show_done"), r.int("default_priority"), r.flag("default_due"),
                r.text("pos").orEmpty(), id != "inbox" && r.flag("archived"), id != "inbox" && r.flag("deleted"),
            )
            "task" -> {
                val done = r.text("done")
                insert(
                    "tasks", id, r.text("list") ?: "inbox", r.text("parent"), r.stamp("parent"),
                    r.text("title").orEmpty(), r.text("notes").orEmpty(), r.text("start"), r.text("due"),
                    r.int("priority").coerceIn(0, 3), r.json("repeat"), r.text("remind"), r.text("pos").orEmpty(),
                    done, r.stamp("done"), done != null && done == r.text("wont"), r.flag("deleted"), r.flag("purged"),
                    r.text("log_of"), r.flag("project"),
                    // Rust starts from these defaults and resolves the effective tree afterwards.
                    null, "inbox", false,
                )
                for (field in r.values.keys) {
                    if (field.startsWith("tag:") && field.length > 4 && field.toByteArray().size <= 200 && r.flag(field)) {
                        insert("task_tags", id, field.removePrefix("tag:"))
                    }
                }
            }
            "attachment" -> insert(
                "attachments", id, r.text("task").orEmpty(), r.text("name").orEmpty(), r.text("mime").orEmpty(),
                r.int("size").coerceAtLeast(0), r.text("sha256")?.takeIf { SHA256.matches(it) }.orEmpty(), r.flag("deleted"),
            )
            "filter" -> insert(
                "filters", id, r.text("name").orEmpty(), r.json("spec") ?: "{}", r.text("pos").orEmpty(), r.flag("deleted"),
            )
            "blob" -> db.execSQL("DELETE FROM blobs_uploaded WHERE sha256=?", arrayOf(id))
        }
    }

    private class DerivedRegisters {
        val values = mutableMapOf<String, Pair<String, String>>()

        fun text(field: String): String? = parse(field, '"') { it.string().takeIf(String::isNotEmpty) }
        fun flag(field: String): Boolean = raw(field) == "true"
        fun int(field: String): Long = raw(field)?.takeIf { JSON_INTEGER.matches(it) }?.toLongOrNull() ?: 0L
        fun stamp(field: String): String = values[field]?.second.orEmpty()
        fun json(field: String): String? = parse(field, '{') { json -> buildString { json.appendValue(this) } }

        private fun raw(field: String): String? = values[field]?.first?.trim(' ', '\t', '\r', '\n')

        private fun <T> parse(field: String, first: Char, consume: (RegisterJson) -> T): T? {
            val value = raw(field) ?: return null
            if (value.firstOrNull() != first) return null
            return try {
                val json = RegisterJson(value)
                consume(json).takeIf { json.atEnd() }
            } catch (_: InvalidRegisterJson) {
                null
            }
        }
    }

    private class InvalidRegisterJson : Exception()

    /** The migration's serde_json Value subset: strict strings and compact, key-sorted objects. */
    private class RegisterJson(private val source: String) {
        private var pos = 0

        fun atEnd() = pos == source.length

        private fun peek(): Char? = source.getOrNull(pos)

        private fun take(): Char = (peek() ?: throw InvalidRegisterJson()).also { pos++ }

        private fun skipSpace() {
            while (peek() == ' ' || peek() == '\t' || peek() == '\r' || peek() == '\n') pos++
        }

        private fun eat(ch: Char): Boolean = (peek() == ch).also { if (it) pos++ }

        private fun expect(ch: Char) {
            if (!eat(ch)) throw InvalidRegisterJson()
        }

        fun string(): String = buildString {
            expect('"')
            while (true) {
                val ch = take()
                when {
                    ch == '"' -> return@buildString
                    ch == '\\' -> appendEscape(this)
                    ch < ' ' -> throw InvalidRegisterJson()
                    else -> append(ch) // Raw Unicode has already been decoded strictly from the database bytes.
                }
            }
        }

        private fun appendEscape(out: StringBuilder) {
            when (val ch = take()) {
                '"', '\\', '/' -> out.append(ch)
                'b' -> out.append('\b')
                'f' -> out.append('\u000c')
                'n' -> out.append('\n')
                'r' -> out.append('\r')
                't' -> out.append('\t')
                'u' -> {
                    val code = hexChar()
                    if (code.isLowSurrogate()) throw InvalidRegisterJson()
                    out.append(code)
                    if (code.isHighSurrogate()) {
                        expect('\\')
                        expect('u')
                        val low = hexChar()
                        if (!low.isLowSurrogate()) throw InvalidRegisterJson()
                        out.append(low)
                    }
                }
                else -> throw InvalidRegisterJson()
            }
        }

        private fun hexChar(): Char {
            var code = 0
            repeat(4) {
                val ch = take()
                val digit = when (ch) {
                    in '0'..'9' -> ch - '0'
                    in 'a'..'f' -> ch - 'a' + 10
                    in 'A'..'F' -> ch - 'A' + 10
                    else -> throw InvalidRegisterJson()
                }
                code = code * 16 + digit
            }
            return code.toChar()
        }

        fun appendValue(out: StringBuilder, depth: Int = 0) {
            skipSpace()
            val ch = peek()
            when (ch) {
                '{', '[' -> {
                    if (depth == 127) throw InvalidRegisterJson()
                    pos++
                    out.append(ch)
                    if (ch == '{') {
                        val entries = sortedMapOf<String, String>(JSON_KEY_ORDER)
                        members('}') {
                            val key = string()
                            skipSpace()
                            expect(':')
                            // Evaluate even overwritten values: malformed earlier members still invalidate the object.
                            entries[key] = buildString { appendValue(this, depth + 1) }
                        }
                        for ((key, value) in entries) {
                            if (out.last() != '{') out.append(',')
                            quote(out, key)
                            out.append(':').append(value)
                        }
                        out.append('}')
                    } else {
                        members(']') {
                            if (out.last() != '[') out.append(',')
                            appendValue(out, depth + 1)
                        }
                        out.append(']')
                    }
                }
                '"' -> quote(out, string())
                't', 'f', 'n' -> {
                    val literal = when (ch) {
                        't' -> "true"
                        'f' -> "false"
                        else -> "null"
                    }
                    for (c in literal) expect(c)
                    out.append(literal)
                }
                '-', in '0'..'9' -> {
                    val match = JSON_NUMBER.matchAt(source, pos) ?: throw InvalidRegisterJson()
                    pos += match.value.length
                    out.append(serdeNumber(match))
                }
                else -> throw InvalidRegisterJson()
            }
        }

        private fun members(end: Char, item: () -> Unit) {
            skipSpace()
            if (eat(end)) return
            do {
                skipSpace()
                item()
                skipSpace()
            } while (eat(','))
            expect(end)
        }

        private fun quote(out: StringBuilder, text: String) {
            out.append('"')
            for (ch in text) {
                when (ch) {
                    '"', '\\' -> out.append('\\').append(ch)
                    '\b' -> out.append("\\b")
                    '\u000c' -> out.append("\\f")
                    '\n' -> out.append("\\n")
                    '\r' -> out.append("\\r")
                    '\t' -> out.append("\\t")
                    in '\u0000'..'\u001f' -> out.append("\\u00").append(ch.code.toString(16).padStart(2, '0'))
                    else -> out.append(ch)
                }
            }
            out.append('"')
        }

        private fun serdeNumber(match: MatchResult): String {
            val (_, minus, integer, fraction, exponent) = match.groupValues
            val negative = minus.isNotEmpty()
            if (fraction.isEmpty() && exponent.isEmpty()) {
                if (!negative && integer.toULongOrNull() != null) return integer
                if (negative && integer != "0" && match.value.toLongOrNull() != null) return match.value
            }
            // serde_json 1.0.157 without float_roundtrip retains the u64 significand, discards
            // overflow digits and scales with binary64 powers of ten (not JVM parseDouble of the literal).
            var significand = 0uL
            fun consumeDigits(digits: String): Int {
                for ((i, ch) in digits.withIndex()) {
                    val digit = (ch - '0').toULong()
                    if (significand > (ULong.MAX_VALUE - digit) / 10uL) return i
                    significand = significand * 10uL + digit
                }
                return digits.length
            }
            val scale = (integer.length - consumeDigits(integer) - consumeDigits(fraction)).toLong()
            val explicit = if (exponent.isEmpty()) 0 else exponent.toIntOrNull()
            if (explicit == null) {
                if (significand != 0uL && !exponent.startsWith('-')) throw InvalidRegisterJson()
                return "${minus}0.0"
            }
            var power = (scale + explicit).coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt()
            var value = BigInteger(significand.toString()).toDouble()
            while (power < -308 && value != 0.0) {
                value /= 1e308
                power += 308
            }
            if (value == 0.0) return "${minus}0.0"
            if (power > 308) throw InvalidRegisterJson()
            if (power < 0) value /= "1e${-power}".toDouble() else value *= "1e$power".toDouble()
            if (!value.isFinite()) throw InvalidRegisterJson()
            return minus + shortestFloat(value)
        }

        private fun shortestFloat(value: Double): String {
            if (value == 0.0) return "0.0"
            // Find the nearest shortest round-tripping decimal. Adjacent candidates matter at
            // asymmetric binary64 intervals (powers of two); ties round to an even significand.
            val exact = BigDecimal(value)
            var scale = exact.scale() - exact.precision() + 1
            val shortest = (1..17).firstNotNullOf { _ ->
                val rounded = exact.setScale(scale++, RoundingMode.HALF_EVEN)
                val unit = rounded.ulp()
                sequenceOf(rounded, rounded - unit, rounded + unit).firstOrNull { it.toDouble() == value }
            }.stripTrailingZeros()
            val power = shortest.precision() - shortest.scale() - 1
            if (power in -5..15) return shortest.toPlainString().let { if ('.' in it) it else "$it.0" }
            val digits = shortest.unscaledValue().toString()
            val mantissa = if (digits.length == 1) digits else "${digits[0]}.${digits.substring(1)}"
            return "${mantissa}e${if (power >= 0) "+" else ""}$power"
        }
    }

    private data class TreeNode(val list: String, val gone: Boolean, val stamp: String, val order: Int)

    /** Mirrors db::rebuild_tree without recursion on arbitrarily deep parent chains. */
    private fun rebuildEffectiveTree(db: SQLiteDatabase) {
        val liveLists = db.rawQuery("SELECT id FROM lists WHERE deleted=0", null).use { row ->
            buildSet { while (row.moveToNext()) add(row.getString(0)) }
        }
        val nodes = linkedMapOf<String, TreeNode>()
        val parents = mutableMapOf<String, String>()
        db.rawQuery("SELECT id,list_id,deleted OR purged,parent_stamp,parent_id FROM tasks ORDER BY id COLLATE BINARY", null).use {
            while (it.moveToNext()) {
                val id = it.getString(0)
                nodes[id] = TreeNode(it.getString(1), it.getInt(2) != 0, it.getString(3), nodes.size)
                if (!it.isNull(4)) parents[id] = it.getString(4)
            }
        }
        parents.entries.removeAll { (id, parent) -> id == parent || parent !in nodes }
        val settled = mutableSetOf<String>()
        val cutOrder = compareBy<String>({ nodes.getValue(it).stamp }, { nodes.getValue(it).order })
        for (start in nodes.keys) {
            val path = linkedSetOf<String>()
            var id: String? = start
            while (true) {
                val current = id ?: break
                if (current in settled) break
                if (!path.add(current)) {
                    // The final tie-break is binary ID order, not Java's UTF-16 ordering.
                    parents.remove(checkNotNull(path.dropWhile { it != current }.maxWithOrNull(cutOrder)))
                    break
                }
                id = parents[current]
            }
            settled.addAll(path)
        }
        val effective = mutableMapOf<String, Pair<String, Boolean>>()
        for (start in nodes.keys) {
            val chain = mutableListOf<String>()
            var id = start
            while (id !in effective) {
                val parent = parents[id]
                if (parent == null) {
                    val root = nodes.getValue(id)
                    effective[id] = (root.list.takeIf { it in liveLists } ?: "inbox") to root.gone
                    break
                }
                chain += id
                id = parent
            }
            val (list, rootGone) = effective.getValue(id)
            var gone = rootGone
            for (child in chain.asReversed()) {
                gone = gone || nodes.getValue(child).gone
                effective[child] = list to gone
            }
        }
        db.compileStatement("UPDATE tasks SET eff_parent=?, eff_list=?, eff_deleted=? WHERE id=?").use { statement ->
            for ((id, state) in effective) {
                val (list, gone) = state
                val parent = parents[id]
                if (parent == null && list == "inbox" && !gone) continue
                if (parent == null) statement.bindNull(1) else statement.bindString(1, parent)
                statement.bindString(2, list)
                statement.bindLong(3, if (gone) 1L else 0L)
                statement.bindString(4, id)
                statement.executeUpdateDelete()
            }
        }
    }

    private fun readVersions(db: SQLiteDatabase): Pair<String, String> {
        if (!tableExists(db, "meta")) return "missing" to "missing"
        return db.rawQuery(
            """
            SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
                   coalesce((SELECT value FROM meta WHERE key='derived_version'), '')
            """.trimIndent(),
            null,
        ).use { row ->
            check(row.moveToFirst())
            row.getString(0) to row.getString(1)
        }
    }

    /**
     * Absent register tables are named before the register read or the write statements, so a
     * store that never had them reports its versions rather than a raw `no such table`.
     */
    private fun requireRegisterTables(db: SQLiteDatabase, schema: String, derived: String) {
        val missing = REGISTER_TABLES.filterNot { tableExists(db, it) }
        if (missing.isNotEmpty()) {
            throw damaged(
                "register table(s) missing: ${missing.joinToString(", ")}; " +
                    "observed schema_version=$schema, derived_version=$derived",
            )
        }
    }

    private fun readRegister(db: SQLiteDatabase): Pair<String, String> =
        db.rawQuery(
            """
            SELECT coalesce((SELECT value FROM meta WHERE key='device'), ''),
                   coalesce((SELECT max(stamp) FROM fields), '')
            """.trimIndent(),
            null,
        ).use { row ->
            check(row.moveToFirst())
            row.getString(0) to row.getString(1)
        }

    /**
     * Prepares the exact statements the write path runs on the read-only connection. SQLite
     * resolves tables and columns at prepare time, so a store whose projection does not match the
     * write is refused here, before the writable open can recover, checkpoint or convert its
     * journal. Preparing does not execute the statements.
     */
    private fun checkWriteTarget(db: SQLiteDatabase, schema: String, derived: String, format: Format) {
        for (sql in WRITE_STATEMENTS) {
            try {
                db.compileStatement(sql).use { }
            } catch (error: SQLiteException) {
                throw damaged(
                    "write target is incompatible: ${error.message ?: error.javaClass.simpleName}; " +
                        "observed schema_version=$schema, derived_version=$derived; " +
                        "store journal: ${format.label}",
                )
            }
        }
    }

    private fun tableExists(db: SQLiteDatabase, name: String): Boolean =
        db.rawQuery("SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?", arrayOf(name)).use { row ->
            row.moveToFirst() && row.getInt(0) == 1
        }

    private fun checkTarget(db: SQLiteDatabase, id: String) {
        val found = db.rawQuery("SELECT count(*) FROM tasks WHERE id=? AND purged=0", arrayOf(id)).use { row ->
            row.moveToFirst() && row.getInt(0) == 1
        }
        check(found) { "task not found" }
    }

    private fun checkClock(device: String, last: String) {
        if (!LogicalClock.valid("000000000000-0000-$device") || (last.isNotEmpty() && !LogicalClock.valid(last))) {
            throw damaged("invalid stored clock")
        }
    }

    private fun checkSupported(schema: String, derived: String, format: Format, allowUpgrade: Boolean = false) {
        check(schema == "2" && (derived == "5" || (allowUpgrade && derived == "4"))) {
            "unsupported data schema: observed schema_version=$schema, derived_version=$derived; " +
                "${requiredVersions(allowUpgrade)}; store journal: ${format.label}"
        }
    }

    private fun requiredVersions(allowUpgrade: Boolean) =
        "required schema_version=2, derived_version=" + if (allowUpgrade) "4 or 5" else "5"

    private companion object {
        val SQLITE_MAGIC: ByteArray = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)
        val REGISTER_TABLES = listOf("fields", "tasks")
        const val UPDATE_DERIVED_VERSION = "UPDATE meta SET value='5' WHERE key='derived_version' AND value='4'"
        const val REGISTER_CHUNK_BYTES = 64 * 1024

        val JSON_INTEGER = Regex("-?(0|[1-9][0-9]*)")
        val JSON_NUMBER = Regex("(-?)(0|[1-9][0-9]*+)(?:\\.([0-9]++))?(?:[eE]([+-]?[0-9]++))?")
        // Rust's BTreeMap orders by UTF-8; UTF-16 puts supplementary characters before U+E000.
        val JSON_KEY_ORDER = Comparator<String> { left, right ->
            var i = 0
            while (i < minOf(left.length, right.length)) {
                val cp = left.codePointAt(i)
                val cmp = cp.compareTo(right.codePointAt(i))
                if (cmp != 0) return@Comparator cmp
                i += Character.charCount(cp)
            }
            left.length.compareTo(right.length)
        }
        val SHA256 = Regex("[0-9a-f]{64}")
        val PERSISTENT_COLUMNS = mapOf("fields" to "kind,id,field,value,stamp,dirty", "blobs_uploaded" to "sha256")
        val DERIVED_COLUMNS = mapOf(
            "lists" to "id,name,color,icon,sort,show_done,default_priority,default_due,pos,archived,deleted",
            "tasks" to "id,list_id,parent_id,parent_stamp,title,notes,start,due,priority,repeat,remind,pos," +
                "done,done_stamp,wont,deleted,purged,log_of,project,eff_parent,eff_list,eff_deleted",
            "task_tags" to "task_id,tag",
            "attachments" to "id,task_id,name,mime,size,sha256,deleted",
            "filters" to "id,name,spec,pos,deleted",
        )

        // core/src/db.rs DERIVED_SCHEMA. Do not hide a name collision on a non-derived object.
        val DERIVED_SCHEMA = """
            CREATE TABLE lists (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                color TEXT NOT NULL DEFAULT '',
                icon TEXT NOT NULL DEFAULT '',
                sort TEXT NOT NULL DEFAULT 'manual',
                show_done INTEGER NOT NULL DEFAULT 0,
                default_priority INTEGER NOT NULL DEFAULT 0,
                default_due INTEGER NOT NULL DEFAULT 0,
                pos TEXT NOT NULL DEFAULT '',
                archived INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;

            CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                list_id TEXT NOT NULL DEFAULT 'inbox',
                parent_id TEXT,
                parent_stamp TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                start TEXT,
                due TEXT,
                priority INTEGER NOT NULL DEFAULT 0,
                repeat TEXT,
                remind TEXT,
                pos TEXT NOT NULL DEFAULT '',
                done TEXT,
                done_stamp TEXT NOT NULL DEFAULT '',
                wont INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0,
                purged INTEGER NOT NULL DEFAULT 0,
                log_of TEXT,
                project INTEGER NOT NULL DEFAULT 0,
                eff_parent TEXT,
                eff_list TEXT NOT NULL DEFAULT 'inbox',
                eff_deleted INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;
            CREATE INDEX tasks_parent ON tasks (eff_parent);
            CREATE INDEX tasks_list ON tasks (eff_list);

            CREATE TABLE task_tags (
                task_id TEXT NOT NULL,
                tag TEXT NOT NULL,
                PRIMARY KEY (task_id, tag)
            ) WITHOUT ROWID;
            CREATE INDEX task_tags_tag ON task_tags (tag);

            CREATE TABLE attachments (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL DEFAULT '',
                mime TEXT NOT NULL DEFAULT '',
                size INTEGER NOT NULL DEFAULT 0,
                sha256 TEXT NOT NULL DEFAULT '',
                deleted INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;
            CREATE INDEX attachments_task ON attachments (task_id);

            CREATE TABLE filters (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                spec TEXT NOT NULL DEFAULT '{}',
                pos TEXT NOT NULL DEFAULT '',
                deleted INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;
        """.trimIndent()

        /**
         * The exact statements of the supported write path. `validateReadOnly` prepares these on
         * the read-only connection and the transaction below runs the same strings, so the gate
         * cannot drift from the projection it is meant to protect.
         */
        const val INSERT_FIELD =
            "INSERT OR REPLACE INTO fields(kind,id,field,value,stamp,dirty) VALUES('task',?,'title',?,?,1)"
        const val UPDATE_TASK = "UPDATE tasks SET title=? WHERE id=? AND purged=0"
        val WRITE_STATEMENTS = listOf(INSERT_FIELD, UPDATE_TASK)

        // A rollback mode, never WAL. DELETE removes the journal after a rollback; TRUNCATE and
        // PERSIST leave it on disk, so a refused write would change the directory.
        const val LEGACY_JOURNAL_MODE = "DELETE"
        val LEGACY_FLAGS = SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS
        val WAL_FLAGS = LEGACY_FLAGS or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING

        /** Modes that are a rollback journal. `memory` and `off` are not: they keep no journal. */
        val ROLLBACK_JOURNAL_MODES = setOf("delete", "truncate", "persist")
    }
}

/**
 * Kept out of [NativeStore] so that loading the store on API 26/27 does not resolve the API 28
 * `OpenParams` class. Only the API 28+ path calls it.
 *
 * `setJournalMode` is part of the open configuration: it applies before the first connection and
 * normalizes the mode for the transaction. Sidecar housekeeping is SQLite's, not a change to
 * committed rows; a store refused by the read-only preflight never reaches this call.
 */
private object LegacyOpen {
    fun open(file: File, flags: Int, journalMode: String, errorHandler: DatabaseErrorHandler): SQLiteDatabase =
        SQLiteDatabase.openDatabase(
            file,
            SQLiteDatabase.OpenParams.Builder()
                .setOpenFlags(flags)
                .setJournalMode(journalMode)
                .setErrorHandler(errorHandler)
                .build(),
        )
}

/**
 * A confirmed native write: the rows are durable.
 *
 * [journal] is the journal mode observed after the commit ([Journal.Unknown] when it could not be
 * attested). [closeFailure] is a failure to close the connection after that commit. It cannot undo
 * the rows and is neither a refusal nor an unknown commit: a caller may report it, but must not
 * retry the operation as a rejected write.
 */
internal data class StoreWriteOutcome(val journal: Journal, val closeFailure: Throwable?)

/**
 * What a confirmed native write left behind.
 *
 * Every value means the rows are durable. [Wal] and [Rollback] are observed modes; [Rollback] is a
 * rollback journal (DELETE, TRUNCATE or PERSIST), not a refusal and not proof that a post-commit
 * switch ran. [Unknown] means the commit stands but `PRAGMA journal_mode` could not be observed or
 * named neither WAL nor a rollback journal. A caller must not retry any of them as a rejected
 * write, and must verify [Unknown] rather than assume either journal.
 */
internal enum class Journal {
    Wal,
    Rollback,
    Unknown,
}

/**
 * The native write may or may not have committed.
 *
 * `endTransaction()` threw after the transaction was marked successful. Android gives no property
 * that distinguishes a failed COMMIT from a COMMIT that succeeded and then failed to release its
 * connection, so this is not a refusal: the row may already be durable. A caller must verify the
 * stored row and must not retry the operation as a rejected write.
 */
internal class CommitUnknownException(path: String, operation: String, readback: String, cause: Throwable) :
    RuntimeException(
        "$operation outcome unknown: $path; the transaction was marked successful but endTransaction() " +
            "threw, so changes may be committed; verify $readback instead of retrying the operation",
        cause,
    )
