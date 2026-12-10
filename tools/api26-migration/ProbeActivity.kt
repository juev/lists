package org.evsyukov.lists

import android.app.Activity
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.system.Os
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import kotlin.concurrent.thread

/** No app wiring: the temporary APK contains this Activity and the two pinned store sources. */
class ProbeActivity : Activity() {
    private val tag = "API26ACT_ACTIVITY"
    private val protocol = "api26-migration-guest/1"
    private val tables = listOf(
        "attachments", "blobs_uploaded", "caldav_calendars", "caldav_items", "fields", "filters",
        "kept", "lists", "meta", "outbox", "peers", "task_tags", "tasks",
    )
    private val noDelete = DatabaseErrorHandler { error("diagnostic copy is corrupt: ${it.path}") }
    private lateinit var launch: String
    private lateinit var workspace: File
    private var started = false
    private val relations = JSONArray()
    private val relationIds = mutableMapOf<String, Int>()

    private fun mark(message: String) = Log.i(tag, "launch=$launch $message")
    private fun obj(vararg entries: Pair<String, Any?>) = JSONObject().apply {
        entries.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
    }
    private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
    private fun sha(bytes: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
    private fun dbBytes(file: File): ByteArray = file.inputStream().use {
        it.readBytesBounded().also { bytes ->
            check(bytes.size > 100 && bytes.copyOfRange(0, 16).contentEquals("SQLite format 3\u0000".toByteArray()))
        }
    }
    private fun java.io.InputStream.readBytesBounded(): ByteArray {
        val result = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val size = read(buffer)
            if (size < 0) break
            check(result.size() + size <= 256 * 1024) { "database exceeds snapshot cap" }
            result.write(buffer, 0, size)
        }
        return result.toByteArray()
    }

    private fun open(file: File, flags: Int) = SQLiteDatabase.openDatabase(
        file.path, null, flags or SQLiteDatabase.NO_LOCALIZED_COLLATORS, noDelete,
    )
    private fun scalar(db: SQLiteDatabase, sql: String): String = db.rawQuery(sql, null).use {
        check(it.moveToFirst())
        it.getString(0)
    }

    private fun rows(db: SQLiteDatabase, sql: String): JSONArray = db.rawQuery(sql, null).use { cursor ->
        val result = JSONArray()
        while (cursor.moveToNext()) {
            check(result.length() < 128) { "projection exceeds row cap" }
            val row = JSONArray()
            repeat(cursor.columnCount) { i ->
                val cell = JSONArray()
                when (cursor.getType(i)) {
                    Cursor.FIELD_TYPE_NULL -> cell.put("null")
                    Cursor.FIELD_TYPE_INTEGER -> cell.put("int").put(cursor.getLong(i).toString())
                    Cursor.FIELD_TYPE_FLOAT -> cell.put("real").put(
                        java.lang.Long.toHexString(cursor.getDouble(i).toRawBits()).padStart(16, '0'),
                    )
                    Cursor.FIELD_TYPE_STRING -> {
                        val text = cursor.getString(i)
                        check(text.toByteArray(Charsets.UTF_8).size <= 4096) { "projection exceeds text cap" }
                        cell.put("text").put(text)
                    }
                    Cursor.FIELD_TYPE_BLOB -> {
                        val blob = cursor.getBlob(i)
                        check(blob.size <= 4096) { "projection exceeds blob cap" }
                        cell.put("blob").put(hex(blob))
                    }
                    else -> error("unsupported SQLite type")
                }
                row.put(cell)
            }
            result.put(row)
        }
        result
    }

    // Intern complete raw relations by content to keep all eight observations below the transport cap.
    private fun intern(rows: JSONArray): Int = relationIds.getOrPut(rows.toString()) {
        relations.length().also { relations.put(rows) }
    }

    private fun sidecar(file: File, suffix: String): Long? = File(file.path + suffix).let {
        if (!it.exists()) null else {
            check(it.isFile) { "unexpected sidecar entry" }
            it.length()
        }
    }

    private fun snapshot(file: File, name: String): JSONObject {
        val main = dbBytes(file)
        val wal = sidecar(file, "-wal")
        val journal = sidecar(file, "-journal")
        check((wal ?: 0L) == 0L && (journal ?: 0L) == 0L) { "nonempty sidecar at $name" }
        // Once the sole NativeStore handle closes, the main file must suffice. A writable
        // diagnostic open is allowed ONLY on this private snapshot (old SQLite WAL readers).
        val copy = File(workspace, "$name.sqlite")
        check(copy.createNewFile())
        copy.writeBytes(main)
        check(dbBytes(copy).contentEquals(main))
        val header = main.slice(18..19)
        val flags = when (header) {
            listOf<Byte>(1, 1) -> SQLiteDatabase.OPEN_READWRITE
            listOf<Byte>(2, 2) -> SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING
            else -> error("unexpected journal header: $header")
        }
        return open(copy, flags).use { db ->
            check(scalar(db, "PRAGMA encoding") == "UTF-8")
            val state = JSONObject()
            state.put("integrity", intern(rows(db, "PRAGMA integrity_check")))
            state.put("schema", intern(rows(db, "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name")))
            for (table in tables) {
                val count = db.rawQuery("SELECT * FROM $table LIMIT 0", null).use { it.columnCount }
                val order = (1..count).joinToString(",")
                state.put(table, intern(rows(db, "SELECT * FROM $table ORDER BY $order")))
            }
            obj("main" to sha(main), "wal" to wal, "journal" to journal,
                "backup" to File(file.parentFile, "backups").exists(), "state" to state)
        }
    }

    private fun observe(file: File): JSONObject {
        val closes = JSONArray()
        val store = NativeStore(file, closeDatabase = { db ->
            val mode = if (db.isReadOnly) "ro" else "rw"
            val wasOpen = db.isOpen
            db.close()
            closes.put(obj("mode" to mode, "was_open" to wasOpen, "is_open" to db.isOpen))
        })
        val outcome = try {
            val result = store.upgradeDerived()
            if (result == null) obj("kind" to "null")
            else obj("kind" to "returned", "journal" to result.journal.name,
                "close_failure" to result.closeFailure?.javaClass?.name)
        } catch (error: Exception) {
            val message = error.message
            check(message == null || message.toByteArray(Charsets.UTF_8).size <= 2048) { "exception message exceeds cap" }
            obj("kind" to "thrown", "class" to error.javaClass.name, "message" to message,
                "suppressed" to JSONArray(error.suppressed.map { it.javaClass.name }))
        }
        return obj("outcome" to outcome, "closes" to closes)
    }

    private fun capture(id: String, file: File, seedSha: String): JSONObject {
        val before = snapshot(file, "$id-before")
        val call = observe(file)
        val after = snapshot(file, "$id-after")
        return obj("seed_sha256" to seedSha, "before" to before, "call" to call, "after" to after)
    }

    private fun runProbe(target: File): String {
        workspace = File(filesDir, "migration-$launch")
        check(workspace.mkdir() && !target.exists()) { "output is not fresh" }
        val manifest = assets.open("fixtures/manifest.json").bufferedReader(Charsets.UTF_8).use {
            JSONObject(it.readText())
        }
        check(manifest.getString("protocol") == protocol)
        val record = manifest.getJSONObject("cases").getJSONObject("seed").getJSONObject("files").getJSONObject("lists.sqlite")
        val asset = assets.open("fixtures/seed/lists.sqlite").use { it.readBytesBounded() }
        val seedSha = sha(asset)
        check(seedSha == record.getString("sha256") && asset.size == record.getInt("len"))
        fun copy(id: String): File {
            val dir = File(workspace, id)
            check(dir.mkdir())
            return File(dir, "lists.sqlite").apply {
                check(createNewFile())
                writeBytes(asset)
                check(dbBytes(this).contentEquals(asset))
            }
        }
        fun edit(file: File, block: (SQLiteDatabase) -> Unit) {
            open(file, SQLiteDatabase.OPEN_READWRITE).use { db ->
                check(scalar(db, "PRAGMA journal_mode=DELETE") == "delete")
                db.beginTransaction()
                try {
                    block(db)
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        }
        val identity = File(workspace, "sqlite-identity.sqlite")
        val sqlite = open(identity, SQLiteDatabase.CREATE_IF_NECESSARY).use { scalar(it, "SELECT sqlite_version()") }
        mark("android_sdk_int=${Build.VERSION.SDK_INT}")
        mark("build_fingerprint=${Build.FINGERPRINT}")
        mark("files_dir=${filesDir.absolutePath} mode=${"%04o".format(Os.lstat(filesDir.path).st_mode and 0xfff)}")
        mark("sqlite_version=$sqlite")

        val main = copy("main")
        val success = capture("upgrade", main, seedSha)
        val reopen = capture("reopen", main, seedSha)
        val rollback = copy("rollback")
        edit(rollback) {
            it.execSQL("DROP INDEX attachments_task")
            it.execSQL("CREATE INDEX attachments_task ON fields(stamp)")
        }
        val unsupported = copy("unsupported")
        edit(unsupported) { it.execSQL("UPDATE meta SET value='6' WHERE key='derived_version'") }
        val cases = obj("upgrade" to success, "reopen" to reopen,
            "rollback" to capture("rollback", rollback, seedSha),
            "unsupported" to capture("unsupported", unsupported, seedSha))
        val bytes = obj("protocol" to protocol, "launch" to launch, "sqlite" to sqlite,
            "cases" to cases, "relations" to relations).toString().toByteArray(Charsets.UTF_8)
        check(bytes.isNotEmpty() && bytes.size <= manifest.getInt("result_cap")) { "guest result exceeds transport cap" }
        val staging = File(workspace, "result.tmp")
        check(staging.createNewFile())
        staging.writeBytes(bytes)
        check(staging.renameTo(target) && target.readBytes().contentEquals(bytes))
        return sha(bytes)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val nonce = intent.getStringExtra("API26ACT_LAUNCH_ID")
        if (nonce == null || !Regex("[A-Za-z0-9._-]{1,64}").matches(nonce)) {
            finish()
            return
        }
        launch = nonce
        mark("API26ACT_ACTIVITY onCreate pid=${Process.myPid()} uid=${Process.myUid()} sdk=${Build.VERSION.SDK_INT} fingerprint=${Build.FINGERPRINT}")
    }

    override fun onStart() {
        super.onStart()
        if (!::launch.isInitialized || started) return
        started = true
        mark("API26ACT_ACTIVITY onStart pid=${Process.myPid()} uid=${Process.myUid()}")
        thread(name = "api26-migration") {
            val target = File(filesDir, "probe-act-results.txt")
            try {
                val digest = runProbe(target)
                mark("API26ACT_ACTIVITY DONE ok=true results=${target.absolutePath} sha256=$digest")
            } catch (e: Throwable) {
                Log.e(tag, "launch=$launch migration capture failed", e)
                mark("API26ACT_ACTIVITY DONE ok=false results=${target.absolutePath} sha256=")
            } finally {
                runOnUiThread { finish() }
            }
        }
    }
}
