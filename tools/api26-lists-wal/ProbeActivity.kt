package org.evsyukov.lists

import android.app.Activity
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.system.Os
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import kotlin.concurrent.thread

class ProbeActivity : Activity() {
    private lateinit var launch: String
    private var started = false
    private val protocol = "api26-lists-wal-guest/1"
    private val witness = "text:57414C00F09F9A80"
    private val tag = "API26ACT_ACTIVITY"

    private fun mark(value: String) = Log.i(tag, "launch=$launch $value")
    private fun obj(vararg fields: Pair<String, Any?>) = JSONObject().apply {
        fields.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
    }
    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
        .joinToString("") { "%02x".format(it) }
    private fun save(file: File, bytes: ByteArray) {
        check(file.createNewFile()) { "not fresh: ${file.name}" }
        file.writeBytes(bytes)
        check(file.readBytes().contentEquals(bytes))
    }
    private fun bytes(file: File, cap: Int): ByteArray {
        check(file.isFile && file.length() <= cap) { "invalid size or type: ${file.name}" }
        return file.readBytes().also { check(it.size <= cap) }
    }
    private fun scalar(db: SQLiteDatabase, sql: String) = db.rawQuery(sql, null).use {
        check(it.moveToFirst())
        it.getString(0)
    }
    private fun failure(error: Exception) = obj(
        "class" to error.javaClass.name, "message" to error.message?.take(2048),
        "cause" to error.cause?.javaClass?.name, "cause_message" to error.cause?.message?.take(2048),
        "frames" to JSONArray(error.cause?.stackTrace?.take(24).orEmpty().map { "${it.className}.${it.methodName}" }),
        "suppressed" to JSONArray(error.suppressed.map { it.javaClass.name }),
    )

    private fun snapshot(db: SQLiteDatabase, file: File, phase: String): JSONObject {
        val name = scalar(db, "SELECT typeof(name)||':'||hex(name) FROM lists WHERE id='inbox'")
        val main = bytes(file, 256 * 1024)
        fun sidecar(suffix: String) = File(file.path + suffix).let { if (it.exists()) it else null }
        val wal = sidecar("-wal")?.let { bytes(it, 16 * 1024) } ?: byteArrayOf()
        // Preserve pre/post bytes before last-writer close can do SQLite housekeeping.
        save(File(file.parentFile, "$phase.sqlite"), main)
        save(File(file.parentFile, "$phase.sqlite-wal"), wal)
        return obj("main" to sha(main), "wal" to Base64.encodeToString(wal, Base64.NO_WRAP),
            "journal" to sidecar("-journal")?.length(), "shm" to sidecar("-shm")?.length(),
            "name" to name, "writer_open" to db.isOpen, "in_transaction" to db.inTransaction())
    }

    private fun call(file: File): JSONObject {
        val closes = JSONArray()
        val result = obj("closes" to closes)
        val store = NativeStore(file, closeDatabase = { db ->
            val close = obj("mode" to if (db.isReadOnly) "ro" else "rw", "was_open" to db.isOpen)
            closes.put(close)
            try { db.close() } finally { close.put("is_open", db.isOpen) }
        })
        try {
            // Exactly one call, including on a platform that refuses the read-only open.
            val lists = store.lists()
            result.put("rows", JSONArray(lists.map { row ->
                obj("id" to row.id, "name" to row.name, "color" to row.color, "icon" to row.icon,
                    "sort" to row.sort.name.lowercase(Locale.ROOT), "show_done" to row.showDone,
                    "default_priority" to row.defaultPriority.ordinal, "default_due_today" to row.defaultDueToday,
                    "archived" to row.archived, "open_count" to row.openCount.toLong())
            }))
        } catch (error: Exception) {
            result.put("error", failure(error))
        }
        return result
    }

    private fun probe(result: JSONObject, dir: File, manifest: JSONObject) {
        val record = manifest.getJSONObject("cases").getJSONObject("seed").getJSONObject("files").getJSONObject("lists.sqlite")
        val asset = assets.open("fixtures/seed/lists.sqlite").use { it.readBytes() }
        val digest = sha(asset)
        check(asset.size == record.getInt("len") && digest == record.getString("sha256"))
        result.put("seed", digest)
        val file = File(dir, "lists.sqlite")
        save(file, asset)
        val flags = SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING or SQLiteDatabase.NO_LOCALIZED_COLLATORS
        SQLiteDatabase.openDatabase(file.path, null, flags, DatabaseErrorHandler { error("writer corruption: ${it.path}") }).use { db ->
            result.put("mode", scalar(db, "PRAGMA journal_mode"))
            val baseline = snapshot(db, file, "baseline")
            result.put("baseline", baseline)
            check(result.getString("mode") == "wal" && baseline.getString("name") == "text:" &&
                baseline.getString("main") == digest && baseline.getString("wal").isEmpty())
            db.beginTransactionNonExclusive()
            try {
                val auto = scalar(db, "PRAGMA wal_autocheckpoint=0").toInt()
                result.put("autocheckpoint", auto)
                check(auto == 0)
                db.execSQL("UPDATE lists SET name=CAST(X'57414C00F09F9A80' AS TEXT) WHERE id='inbox'")
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            val before = snapshot(db, file, "before")
            result.put("before", before)
            check(before.getString("main") == digest && before.getString("wal").length > 44 && before.getString("name") == witness)
            result.put("call", call(file))
            result.put("after", snapshot(db, file, "after"))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val nonce = intent.getStringExtra("API26ACT_LAUNCH_ID")
        if (nonce == null || !Regex("[0-9a-f]{32}").matches(nonce)) { finish(); return }
        launch = nonce
        mark("API26ACT_ACTIVITY onCreate pid=${Process.myPid()} uid=${Process.myUid()} sdk=${Build.VERSION.SDK_INT} fingerprint=${Build.FINGERPRINT}")
    }

    override fun onStart() {
        super.onStart()
        if (!::launch.isInitialized || started) return
        started = true
        mark("API26ACT_ACTIVITY onStart pid=${Process.myPid()} uid=${Process.myUid()}")
        thread(name = "api26-lists-wal") {
            val target = File(filesDir, "probe-act-results.txt")
            try {
                val dir = File(filesDir, "lists-wal-$launch")
                check(dir.mkdir() && !target.exists()) { "output is not fresh" }
                val sqlite = SQLiteDatabase.create(null).use { scalar(it, "SELECT sqlite_version()") }
                mark("android_sdk_int=${Build.VERSION.SDK_INT}")
                mark("build_fingerprint=${Build.FINGERPRINT}")
                mark("files_dir=${filesDir.absolutePath} mode=${"%04o".format(Os.lstat(filesDir.path).st_mode and 0xfff)}")
                mark("sqlite_version=$sqlite")
                val result = obj("protocol" to protocol, "launch" to launch, "sqlite" to sqlite)
                val manifest = assets.open("fixtures/manifest.json").bufferedReader().use { JSONObject(it.readText()) }
                check(manifest.getString("protocol") == protocol)
                try { probe(result, dir, manifest) } catch (error: Exception) { result.put("failure", failure(error)) }
                val data = result.toString().toByteArray(Charsets.UTF_8)
                check(data.size <= manifest.getInt("result_cap"))
                val staging = File(dir, "result.tmp")
                save(staging, data)
                check(!target.exists() && staging.renameTo(target) && target.readBytes().contentEquals(data))
                // DONE attests capture, never a semantic pass.
                mark("API26ACT_ACTIVITY DONE ok=true results=${target.absolutePath} sha256=${sha(data)}")
            } catch (error: Exception) {
                Log.e(tag, "launch=$launch WAL lists capture failed", error)
                mark("API26ACT_ACTIVITY DONE ok=false results=${target.absolutePath} sha256=")
            } finally {
                runOnUiThread { finish() }
            }
        }
    }
}
