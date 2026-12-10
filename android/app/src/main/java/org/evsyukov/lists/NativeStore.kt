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
 * returned [RenameOutcome] is a confirmed commit: [RenameOutcome.journal] reports the mode read back
 * from the store ([Journal.Unknown] when it could not be attested), and [RenameOutcome.closeFailure]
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
     * [RenameOutcome] describes a confirmed commit: [Journal.Wal] and [Journal.Rollback] are
     * observed modes, and [Journal.Unknown] means the rows are durable but the mode could not be
     * observed. A non-null [RenameOutcome.closeFailure] means the commit was confirmed and the
     * connection then failed to close; the rows are durable and the call is still not a refusal.
     */
    fun rename(id: String, title: String, now: ULong): RenameOutcome {
        // Match Rust's Unicode White_Space rather than Java's additional control separators.
        val trimmed = title.trim { (it.isWhitespace() && it !in '\u001c'..'\u001f') || it == '\u0085' }
        require(id.isNotEmpty() && id.toByteArray().size <= 200 && trimmed.isNotEmpty()) { "invalid task id or title" }
        check(file.isFile) { "database not found: ${file.path}" }

        // The header is read before any SQLite open, so a non-database is refused without giving
        // Android a chance to treat it as corrupt. It also separates the live WAL store from a
        // legacy rollback-journal store.
        val format = readFormat()
        // Validate the whole read side, and prepare the exact write statements, before the
        // writable open. Opening a store writable is not just a read: SQLite recovers and
        // checkpoints a crashed WAL, and `ENABLE_WRITE_AHEAD_LOGGING` converts a rollback-journal
        // file to the WAL format. Both mutate a store that this call is about to refuse, so a
        // store whose schema or write projection cannot be read is never opened writable.
        validateReadOnly(format, id)
        // A path can be replaced between the preflight and the writable open. Refuse a format
        // change here; a same-format replacement is caught by the schema check on the writable
        // connection before any data write. A non-WAL replacement of a legacy store is the
        // documented residual of the single-owner contract.
        check(readFormat() == format) {
            "database changed between validation and write: ${file.path}; refusing to modify it"
        }

        // The writable open chooses the journal mode explicitly; see [openWritable]. A failed
        // write must leave the file in the rollback journal it had, so the WAL switch is deferred
        // until after the commit.
        return openWritable(format) { db ->
            db.beginTransactionNonExclusive()
            try {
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
                throw CommitUnknownException(file.path, error)
            }
            // Reached only after endTransaction() returned: COMMIT completed. The journal switch is
            // a postcondition of the successful write, not part of the transaction; a failure there
            // cannot undo the rows. The result distinguishes an observed WAL/rollback journal from a
            // journal that could not be observed ([Journal.Unknown]) and is never a refusal. A
            // close failure after this return is carried separately in [RenameOutcome.closeFailure].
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
     * cannot undo the rows and is carried separately in [RenameOutcome.closeFailure], not turned
     * into a refusal or an unknown commit.
     */
    private fun openWritable(format: Format, block: (SQLiteDatabase) -> Journal): RenameOutcome =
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
    private fun openLegacyExplicit(block: (SQLiteDatabase) -> Journal): RenameOutcome {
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
    ): RenameOutcome {
        val (journal, closeFailure) = openWithLifecycle(factory, block)
        return RenameOutcome(journal, closeFailure)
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
     * Reads the versions, the clock seed, the register and the target row from a read-only
     * connection. SQLite before 3.22 (Android 8) cannot read a WAL store read-only, and a crashed
     * WAL may still need the writable connection. In both cases the store is refused rather than
     * opened writable: a writable open recovers and checkpoints it before the schema is known to
     * be supported. This is reported as an unvalidated store, not as an unsupported schema, so no
     * device support is claimed for the read-only gate that could not run.
     */
    private fun validateReadOnly(format: Format, id: String) {
        try {
            open(SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS) { db ->
                val ordered = validatedFacts(db, format)
                checkClock(ordered.device, ordered.last)
                // A missing target is a refusal too; checking it here keeps the journal unconverted
                // when there is nothing to rename.
                checkTarget(db, id)
            }
        } catch (error: SQLiteCantOpenDatabaseException) {
            throw unvalidated(format, error)
        } catch (error: SQLiteReadOnlyDatabaseException) {
            throw unvalidated(format, error)
        } catch (error: SQLiteException) {
            // A read-only WAL open can fail with a platform-specific code; never fall back to a
            // writable open because the schema was not validated. Corruption was already turned
            // into a damaged-database refusal by [open].
            throw unvalidated(format, error)
        }
    }

    private fun unvalidated(format: Format, error: SQLiteException): IllegalStateException =
        IllegalStateException(
            "unvalidated database: ${file.path}; refusing to modify it " +
                "(read-only validation failed for the ${format.label} store: " +
                "${error.message ?: error.javaClass.simpleName}; " +
                "required schema_version=2, derived_version=5)",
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

    private fun checkSupported(schema: String, derived: String, format: Format) {
        check(schema == "2" && derived == "5") {
            "unsupported data schema: observed schema_version=$schema, derived_version=$derived; " +
                "required schema_version=2, derived_version=5; store journal: ${format.label}"
        }
    }

    private companion object {
        val SQLITE_MAGIC: ByteArray = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)
        val REGISTER_TABLES = listOf("fields", "tasks")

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
 * A confirmed rename: the rows are durable.
 *
 * [journal] is the journal mode observed after the commit ([Journal.Unknown] when it could not be
 * attested). [closeFailure] is a failure to close the connection after that commit. It cannot undo
 * the rows and is neither a refusal nor an unknown commit: a caller may report it, but must not
 * retry the rename as a rejected write.
 */
internal data class RenameOutcome(val journal: Journal, val closeFailure: Throwable?)

/**
 * What a confirmed rename left behind.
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
 * The rename may or may not have committed.
 *
 * `endTransaction()` threw after the transaction was marked successful. Android gives no property
 * that distinguishes a failed COMMIT from a COMMIT that succeeded and then failed to release its
 * connection, so this is not a refusal: the row may already be durable. A caller must verify the
 * stored row and must not retry the rename as a rejected write.
 */
internal class CommitUnknownException(path: String, cause: Throwable) :
    RuntimeException(
        "rename outcome unknown: $path; the transaction was marked successful but endTransaction() " +
            "threw, so the row may be committed; verify the stored row instead of retrying the rename",
        cause,
    )
