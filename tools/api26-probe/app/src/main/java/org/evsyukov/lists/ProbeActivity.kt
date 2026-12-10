package org.evsyukov.lists

import android.app.Activity
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.system.Os
import android.system.OsConstants
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Plain Activity harness for the exact candidate NativeStore/LogicalClock. It never uses
 * instrumentation: `am start -n <pkg>/org.evsyukov.lists.ProbeActivity` is enough.
 *
 * Each case A-D is materialised as a fresh copy of an embedded Rust full-schema fixture inside the
 * app's own filesDir. Only NativeStore.rename touches that copy. Logical readbacks run on a second,
 * disposable copy, so the before/after file snapshots around the call are not perturbed by this
 * harness' own reads. All output goes to filesDir/probe-act-results.txt and logcat tag
 * API26ACT_ACTIVITY.
 */
class ProbeActivity : Activity() {
    private val tag = "API26ACT_ACTIVITY"
    private val out = StringBuilder()
    private var started = false
    private var launch = ""
    private val worker = Executors.newSingleThreadExecutor()

    private val noDelete = object : DatabaseErrorHandler {
        override fun onCorruption(dbObj: SQLiteDatabase) =
            throw SQLiteDatabaseCorruptException("probe refuses to delete ${dbObj.path}")
    }

    private fun line(s: String) {
        out.append(s).append('\n')
        // The result file keeps its exact format; only the log line is tagged. That lets the
        // collector select this launch's lines (and only its DONE) without a global
        // `logcat -c`, which API 26 refuses.
        val logged = if (launch.isEmpty()) s else "launch=$launch $s"
        Log.i(tag, logged.lineSequence().joinToString(" "))
    }

    private fun encode(o: Any): String = o.toString()

    // lstat, not stat: the mode and the type are the entry itself, never a followed target.
    private fun modeOf(f: File): String = try {
        "%04o".format(Os.lstat(f.path).st_mode and 0xfff)
    } catch (t: Throwable) {
        "????"
    }

    private fun typeOf(f: File): String = try {
        when (Os.lstat(f.path).st_mode and OsConstants.S_IFMT) {
            OsConstants.S_IFREG -> "file"
            OsConstants.S_IFDIR -> "dir"
            OsConstants.S_IFLNK -> "symlink"
            else -> "other"
        }
    } catch (t: Throwable) {
        "unavailable"
    }

    private fun chmod(f: File, mode: Int) {
        Os.chmod(f.path, mode)
    }

    private fun isRegular(f: File): Boolean = typeOf(f) == "file"

    // A directory this harness owns: the entry itself is a directory (lstat, no follow).
    private fun ownedDir(dir: File, issues: JSONArray, what: String): Boolean {
        val kind = typeOf(dir)
        if (kind != "dir") {
            note(issues, "$what: $kind instead of an owned directory; affected case stopped")
            return false
        }
        return true
    }

    // A fresh output this run owns: it must not exist yet, then must be a real directory.
    // Reusing an existing path (even an empty one) is refused; nothing is deleted.
    private fun freshDir(dir: File, issues: JSONArray, what: String): Boolean {
        val existing = typeOf(dir)
        if (existing != "unavailable") {
            note(issues, "$what: $existing already exists; refusing to reuse it")
            return false
        }
        if (!dir.mkdirs()) {
            note(issues, "$what: mkdirs failed; no owned directory")
            return false
        }
        return ownedDir(dir, issues, what)
    }

    // The type gate: a non-regular entry is recorded, never chmodded, copied or hashed.
    private fun note(issues: JSONArray, message: String) {
        issues.put(message)
        line("type_gate: $message")
    }

    private fun sha256(f: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { input ->
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun headerVersions(f: File): Pair<Int, Int> {
        val b = f.inputStream().use { input ->
            val buf = ByteArray(100)
            var off = 0
            while (off < buf.size) {
                val n = input.read(buf, off, buf.size - off)
                if (n < 0) break
                off += n
            }
            buf.copyOf(off)
        }
        if (b.size < 100) throw IllegalStateException("header too short: ${b.size}")
        return (b[18].toInt() and 0xff) to (b[19].toInt() and 0xff)
    }

    private fun fileState(f: File): JSONObject {
        val o = JSONObject()
        val type = typeOf(f)
        // Length and mode come from the same no-follow lstat as the type; a symlink records
        // the link's own length, not its target's, and is never hashed through.
        val stat = try { Os.lstat(f.path) } catch (t: Throwable) { null }
        o.put("type", type)
        o.put("len", stat?.st_size ?: -1L)
        o.put("mode", modeOf(f))
        if (type == "file") {
            o.put("sha256", sha256(f))
            if (f.name == "lists.sqlite") {
                val (w, r) = headerVersions(f)
                o.put("header_write", w)
                o.put("header_read", r)
            }
        }
        return o
    }

    private fun snapshot(dir: File): JSONObject {
        val o = JSONObject()
        o.put("dir", dir.name)
        o.put("dir_mode", modeOf(dir))
        val kind = typeOf(dir)
        o.put("type", kind)
        val files = JSONObject()
        // Never list a symlink or a replaced entry: only an owned directory is read.
        if (kind == "dir") {
            dir.listFiles().orEmpty().sortedBy { it.name }.forEach { files.put(it.name, fileState(it)) }
        }
        o.put("files", files)
        return o
    }

    private fun copyAsset(assetPath: String, dst: File) {
        assets.open(assetPath).use { input -> dst.outputStream().use { output -> input.copyTo(output) } }
    }

    /** Copies one case's fixture files out of the APK assets and sets the contract modes. */
    private fun materialise(base: File, caseDir: File, caseKey: String, caseJson: JSONObject,
                            issues: JSONArray): Boolean {
        if (!ownedDir(base, issues, "case $caseKey parent")) return false
        if (!freshDir(caseDir, issues, "case $caseKey")) return false
        chmod(caseDir, 0x1c0) // 0700
        val files = caseJson.getJSONObject("files")
        for (name in files.keys()) {
            val dst = File(caseDir, name)
            // Never write through a pre-existing symlink or other non-regular entry.
            val existing = typeOf(dst)
            if (existing != "unavailable" && existing != "file") {
                note(issues, "case $caseKey/$name: $existing exists before copy; not written")
                continue
            }
            copyAsset("fixtures/$caseKey/$name", dst)
            if (!isRegular(dst)) {
                note(issues, "case $caseKey/$name: ${typeOf(dst)} after copy; no chmod")
                continue
            }
            chmod(dst, 0x180) // 0600
        }
        return true
    }

    private fun applyRestricted(caseDir: File, issues: JSONArray) {
        if (!ownedDir(caseDir, issues, caseDir.name)) return
        caseDir.listFiles().orEmpty().forEach {
            if (isRegular(it)) chmod(it, 0x100) // 0400
            else note(issues, "${caseDir.name}/${it.name}: ${typeOf(it)}; not chmodded to 0400")
        }
        chmod(caseDir, 0x140) // 0500
    }

    private fun restoreOwned(caseDir: File, issues: JSONArray) {
        if (!ownedDir(caseDir, issues, caseDir.name)) return
        chmod(caseDir, 0x1c0) // 0700
        caseDir.listFiles().orEmpty().forEach {
            if (isRegular(it)) chmod(it, 0x180) // 0600
            else note(issues, "${caseDir.name}/${it.name}: ${typeOf(it)}; not restored to 0600")
        }
    }

    private fun text(db: SQLiteDatabase, sql: String, args: Array<String>? = null): String? =
        db.rawQuery(sql, args).use { c -> if (c.moveToFirst()) c.getString(0) else null }

    private fun readback(srcDir: File, verifyDir: File, expected: Set<String>,
                         targetId: String, issues: JSONArray): JSONObject {
        if (!ownedDir(srcDir, issues, srcDir.name)) {
            throw IllegalStateException("source is not an owned directory")
        }
        // Validate the source before touching an output: the source must be exactly the
        // manifest's regular files, not a superset with an entry the copy would inherit.
        val sourceEntries = srcDir.listFiles().orEmpty()
        for (entry in sourceEntries) {
            if (!isRegular(entry)) {
                note(issues, "${srcDir.name}/${entry.name}: ${typeOf(entry)}; not a fixture")
            }
        }
        val sourceNames = sourceEntries.filter { isRegular(it) }.map { it.name }.toSet()
        // A successful case may checkpoint and drop its WAL sidecar, and a write may leave a
        // transient `lists.sqlite-<suffix>` sidecar; anything else is unexpected.
        val allowed = { name: String ->
            name in expected || Regex("^lists\\.sqlite-[a-z]+$").matches(name)
        }
        if (sourceNames.any { !allowed(it) } || "lists.sqlite" !in sourceNames ||
            sourceEntries.size != sourceNames.size) {
            note(issues, "${srcDir.name}: source entries are not the manifest's files")
            throw IllegalStateException("source fixture is not the manifest's files")
        }
        if (!freshDir(verifyDir, issues, verifyDir.name)) {
            throw IllegalStateException("readback directory is not a fresh owned directory")
        }
        chmod(verifyDir, 0x1c0)
        // Copy only regular entries: a symlink or a device node is never followed.
        sourceEntries.forEach {
            if (!isRegular(it)) return@forEach
            it.copyTo(File(verifyDir, it.name))
        }
        // Reject an unexpected or non-regular entry before SQLite is opened on the copy.
        val verifyEntries = verifyDir.listFiles().orEmpty()
        for (entry in verifyEntries) {
            if (!isRegular(entry)) {
                note(issues, "${verifyDir.name}/${entry.name}: ${typeOf(entry)}; not opened")
            }
        }
        val verifyNames = verifyEntries.filter { isRegular(it) }.map { it.name }.toSet()
        if (verifyNames != sourceNames || verifyEntries.size != sourceNames.size) {
            note(issues, "${verifyDir.name}: readback copy is not exactly the source files")
            throw IllegalStateException("readback copy is not exactly the source files")
        }
        verifyEntries.forEach { chmod(it, 0x180) }

        val o = JSONObject()
        val db = SQLiteDatabase.openDatabase(
            File(verifyDir, "lists.sqlite").path, null,
            SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS, noDelete,
        )
        try {
            o.put("schema_version", text(db, "SELECT value FROM meta WHERE key='schema_version'"))
            o.put("derived_version", text(db, "SELECT value FROM meta WHERE key='derived_version'"))
            o.put("device", text(db, "SELECT value FROM meta WHERE key='device'"))
            o.put("last_stamp", text(db, "SELECT max(stamp) FROM fields"))
            o.put("wal_probe", text(db, "SELECT value FROM meta WHERE key='wal_probe'"))
            o.put("journal_mode", text(db, "PRAGMA journal_mode"))
            o.put("fields_count", text(db, "SELECT count(*) FROM fields"))
            o.put("tasks_count", text(db, "SELECT count(*) FROM tasks"))
            o.put("lists_count", text(db, "SELECT count(*) FROM lists"))
            o.put("integrity", text(db, "PRAGMA integrity_check"))
            val tasks = JSONArray()
            db.rawQuery("SELECT id,title FROM tasks ORDER BY id", null).use { c ->
                while (c.moveToNext()) tasks.put(JSONArray().put(c.getString(0)).put(c.getString(1)))
            }
            o.put("tasks", tasks)
            val target = JSONObject()
            db.rawQuery(
                "SELECT value,stamp FROM fields WHERE kind='task' AND id=? AND field='title'",
                arrayOf(targetId),
            ).use { c ->
                if (c.moveToFirst()) {
                    target.put("value", c.getString(0))
                    target.put("stamp", c.getString(1))
                }
            }
            o.put("title_field", target)
        } finally {
            db.close()
        }
        return o
    }

    private fun describe(t: Throwable): JSONObject {
        val o = JSONObject()
        o.put("class", t.javaClass.name)
        o.put("message", t.message ?: "(none)")
        t.cause?.let { o.put("cause_class", it.javaClass.name); o.put("cause_message", it.message ?: "(none)") }
        return o
    }

    private fun diff(before: JSONObject, after: JSONObject): JSONObject {
        val b = before.getJSONObject("files")
        val a = after.getJSONObject("files")
        val changed = JSONArray()
        val unchanged = JSONArray()
        val created = JSONArray()
        val missing = JSONArray()
        for (name in a.keys()) {
            if (!b.has(name)) {
                created.put(name)
            } else if (b.getJSONObject(name).optString("sha256") == a.getJSONObject(name).optString("sha256") &&
                b.getJSONObject(name).optLong("len") == a.getJSONObject(name).optLong("len")
            ) {
                unchanged.put(name)
            } else {
                changed.put(name)
            }
        }
        for (name in b.keys()) if (!a.has(name)) missing.put(name)
        return JSONObject()
            .put("created", created)
            .put("changed", changed)
            .put("removed", missing)
            .put("unchanged", unchanged)
    }

    private fun stoppedRecord(caseKey: String, caseJson: JSONObject, dir: File,
                              issues: JSONArray, started: Long, reason: String): JSONObject {
        val snap = snapshot(dir)
        return JSONObject()
            .put("case", caseKey)
            .put("label", caseJson.optString("label", caseKey))
            .put("purpose", caseJson.optString("purpose", ""))
            .put("fixture_sha_ok", false)
            .put("restricted", caseJson.optBoolean("restricted", false))
            .put("dir_mode_before", snap.getString("dir_mode"))
            .put("files_before", snap.getJSONObject("files"))
            .put("type_violations", issues)
            .put("stopped_before_rename", true)
            .put("rename", JSONObject()
                .put("result", "stopped")
                .put("error", JSONObject()
                    .put("class", "probe.InvalidOwnedDirectory")
                    .put("message", reason)))
            .put("elapsed_ms", System.currentTimeMillis() - started)
    }

    private fun runCase(caseKey: String, caseJson: JSONObject, base: File, manifest: JSONObject): JSONObject {
        val label = caseJson.getString("label")
        val started = System.currentTimeMillis()
        val dir = File(base, "case-$caseKey")
        line("--- case $caseKey ($label): ${caseJson.getString("purpose")} ---")
        val typeIssues = JSONArray()
        if (!materialise(base, dir, caseKey, caseJson, typeIssues)) {
            // The owned directory itself is wrong: do not chmod, copy or rename in it.
            val record = stoppedRecord(caseKey, caseJson, dir, typeIssues, started,
                "case directory was not an owned directory; stopped before materialise")
            line("RESULT $caseKey ${encode(record)}")
            return record
        }
        if (typeIssues.length() > 0) {
            // A non-regular fixture entry means the fixture is not the manifest's fixture;
            // stop before the rename and keep the forensic snapshot.
            val record = stoppedRecord(caseKey, caseJson, dir, typeIssues, started,
                "fixture entries failed the no-follow type gate; stopped before rename")
            line("RESULT $caseKey ${encode(record)}")
            return record
        }

        val expected = caseJson.getJSONObject("files")
        var fixtureOk = true
        for (name in expected.keys()) {
            val want = expected.getJSONObject(name).getString("sha256")
            val fixture = File(dir, name)
            val kind = typeOf(fixture)
            if (kind != "file") {
                fixtureOk = false
                note(typeIssues, "case $caseKey/$name: $kind before the digest; not read")
                line("case=$caseKey fixture_file=$name expected=$want actual=type:$kind")
                continue
            }
            val got = try {
                sha256(fixture)
            } catch (t: Throwable) {
                fixtureOk = false
                line("case=$caseKey fixture_file=$name expected=$want " +
                    "actual=unreadable:${t.javaClass.name}")
                continue
            }
            if (want != got) fixtureOk = false
            line("case=$caseKey fixture_file=$name expected=$want actual=$got")
        }

        val restricted = caseJson.getBoolean("restricted")
        if (restricted) applyRestricted(dir, typeIssues)
        if (typeIssues.length() > 0) {
            // The entry changed while the modes were applied: never rename it.
            val record = stoppedRecord(caseKey, caseJson, dir, typeIssues, started,
                "directory or fixture type changed while applying modes; stopped before rename")
            line("RESULT $caseKey ${encode(record)}")
            return record
        }

        val before = snapshot(dir)
        val beforeKind = before.optString("type")
        if (beforeKind != "dir") {
            val record = stoppedRecord(caseKey, caseJson, dir, typeIssues, started,
                "case directory is $beforeKind before the call; stopped before rename")
            line("RESULT $caseKey ${encode(record)}")
            return record
        }
        line("case=$caseKey dir_before=${encode(JSONObject().put("dir_mode", before.getString("dir_mode")).put("files", before.getJSONObject("files")))}")

        val targetId = manifest.getString("target_id")
        val now = manifest.getLong("now_millis").toULong()
        val title = manifest.getString("rename_title")
        val outcome = JSONObject()
        try {
            NativeStore(File(dir, "lists.sqlite")).rename(targetId, title, now)
            outcome.put("result", "accepted")
        } catch (t: Throwable) {
            outcome.put("result", "refused").put("error", describe(t))
        }

        val afterRestricted = snapshot(dir)
        if (restricted) {
            line("case=$caseKey restricted_after=${encode(afterRestricted)}")
            restoreOwned(dir, typeIssues)
        }
        val after = snapshot(dir)
        val delta = diff(before, after)
        line("case=$caseKey outcome=${outcome.getString("result")}" +
            " after_main_sha=${after.getJSONObject("files").optJSONObject("lists.sqlite")?.optString("sha256")}")

        val verifyDir = File(base, "verify-$caseKey")
        val logicalAfter = try {
            readback(dir, verifyDir, expected.keys().asSequence().toSet(), targetId, typeIssues)
        } catch (t: Throwable) {
            JSONObject().put("error", describe(t))
        }
        // The readback copied the files and opened only the copy. This snapshot proves it:
        // the source must be byte-for-byte and mode-for-mode what it was before the read.
        val sourceAfterReadback = snapshot(dir)

        val record = JSONObject()
        record.put("case", caseKey)
        record.put("label", label)
        record.put("purpose", caseJson.getString("purpose"))
        record.put("fixture_sha_ok", fixtureOk)
        record.put("restricted", restricted)
        record.put("dir_mode_before", before.getString("dir_mode"))
        record.put("dir_mode_after", after.getString("dir_mode"))
        record.put("files_before", before.getJSONObject("files"))
        record.put("files_after", after.getJSONObject("files"))
        if (restricted) {
            record.put("dir_mode_after_restricted", afterRestricted.getString("dir_mode"))
            record.put("files_after_restricted", afterRestricted.getJSONObject("files"))
        }
        record.put("source_after_readback", sourceAfterReadback)
        record.put("type_violations", typeIssues)
        record.put("delta", delta)
        record.put("rename", outcome)
        record.put("expected_logical_before", caseJson.getJSONObject("before"))
        record.put("logical_after_readback", logicalAfter)
        record.put("undo_scope", JSONObject()
            .put("target", "fields row kind='task' id=$targetId field='title'")
            .put("before", caseJson.getJSONObject("before").opt("title_field") ?: JSONObject.NULL)
            .put("after", logicalAfter.opt("title_field") ?: JSONObject.NULL)
            .put("fields_count_before", caseJson.getJSONObject("before").optInt("fields_count"))
            .put("fields_count_after", logicalAfter.optString("fields_count")))
        record.put("elapsed_ms", System.currentTimeMillis() - started)
        line("RESULT $caseKey ${encode(record)}")
        return record
    }

    private fun runProbe() {
        line("android_sdk_int=${Build.VERSION.SDK_INT}")
        line("android_release=${Build.VERSION.RELEASE}")
        line("build_fingerprint=${Build.FINGERPRINT}")
        line("device=${Build.MANUFACTURER} ${Build.MODEL}")
        line("pid=${Process.myPid()} uid=${Process.myUid()}")
        line("min_sdk_declared=${applicationInfo.minSdkVersion} target_sdk_declared=${applicationInfo.targetSdkVersion}")
        line("files_dir=${filesDir.absolutePath} mode=${modeOf(filesDir)}")

        val base = File(filesDir, "probe-act-${Process.myPid()}-${System.nanoTime()}")
        if (typeOf(base) != "unavailable") {
            throw IllegalStateException("base_dir=${base.absolutePath} already exists; refusing to reuse it")
        }
        base.mkdirs()
        // The base must be the directory this run created under the app's filesDir; a
        // symlink or a replaced entry is never chmodded or used for a case.
        if (typeOf(base) != "dir" ||
            !base.canonicalPath.startsWith(filesDir.canonicalPath + File.separator)) {
            throw IllegalStateException("base_dir=${base.absolutePath} type=${typeOf(base)}; not an owned directory")
        }
        chmod(base, 0x1c0)
        line("base_dir=${base.absolutePath}")

        val versionFile = File(base, "version.sqlite")
        SQLiteDatabase.openDatabase(
            versionFile.path, null,
            SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.OPEN_READWRITE or
                SQLiteDatabase.NO_LOCALIZED_COLLATORS,
            noDelete,
        ).use { db -> line("sqlite_version=${text(db, "select sqlite_version()")}") }

        val manifest = JSONObject(assets.open("fixtures/manifest.json").use { it.readBytes().decodeToString() })
        line("fixture_manifest=assets/fixtures/manifest.json target_id=${manifest.getString("target_id")}" +
            " now_millis=${manifest.getLong("now_millis")} rename_title=${manifest.getString("rename_title")}")

        val cases = manifest.getJSONObject("cases")
        val summary = JSONArray()
        for (key in listOf("A", "B", "C", "D")) {
            val cur = File(base, "case-$key")
            line("API26ACT_ACTIVITY case=$key begin")
            val rec = try {
                runCase(key, cases.getJSONObject(key), base, manifest)
            } catch (t: Throwable) {
                val failure = JSONObject()
                    .put("case", key)
                    .put("result", "harness_error")
                    .put("error", describe(t))
                line("RESULT $key ${encode(failure)}")
                failure
            }
            summary.put(JSONObject()
                .put("case", key)
                .put("result", rec.optJSONObject("rename")?.optString("result") ?: rec.optString("result"))
                .put("dir_after", cur.name)
                .put("main_sha_after", rec.optJSONObject("files_after")?.optJSONObject("lists.sqlite")?.optString("sha256"))
                .put("dir_after_files", rec.optJSONObject("files_after")?.keys()?.asSequence()?.toList()))
        }
        line("SUMMARY ${encode(summary)}")
        line("fixtures_root=${base.absolutePath}")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A unique per-launch id supplied by run.sh is required, not optional: it is the
        // only thing that makes this launch's log lines distinguishable from an earlier
        // launch in the same boot. Without a valid one the Activity refuses here -- before
        // it logs a scoped line, starts the worker or creates the results file.
        val requested = intent?.getStringExtra(LAUNCH_EXTRA)
        if (requested == null || !requested.matches(LAUNCH_ID)) {
            Log.i(tag, "API26ACT_ACTIVITY REFUSED: missing or invalid launch id")
            finish()
            return
        }
        launch = requested
        line("API26ACT_ACTIVITY onCreate pid=${Process.myPid()} uid=${Process.myUid()}" +
            " sdk=${Build.VERSION.SDK_INT} fingerprint=${Build.FINGERPRINT}")
    }

    override fun onStart() {
        super.onStart()
        // Second gate: onCreate already finished an invalid launch, and a lifecycle that
        // still reaches onStart must not start the worker or touch the results file.
        if (launch.isEmpty()) {
            finish()
            return
        }
        line("API26ACT_ACTIVITY onStart pid=${Process.myPid()} uid=${Process.myUid()}")
        if (started) return
        started = true
        worker.execute {
            var ok = false
            try {
                runProbe()
                ok = true
            } catch (t: Throwable) {
                line("FATAL ${describe(t)}")
                Log.e(tag, "probe failed", t)
            } finally {
                val target = File(filesDir, "probe-act-results.txt")
                var written = false
                if (typeOf(target) != "unavailable") {
                    // A results file from an earlier run would be reused instead of this
                    // run's bytes; refuse it and leave ok=false below.
                    line("FATAL results=${target.absolutePath} already exists; refusing to reuse it")
                } else {
                    try {
                        target.writeText(out.toString())
                        chmod(target, 0x180)
                        written = isRegular(target) && target.length() > 0L
                    } catch (t: Throwable) {
                        Log.e(tag, "could not write results", t)
                    }
                }
                // Only a completed regular file is hashed and reported as ok=true. A failed
                // or refused write emits ok=false with no digest: a missing result is a
                // FAIL, never a "successful DONE" over stale or partial bytes.
                if (written) {
                    line("API26ACT_ACTIVITY DONE ok=$ok results=${target.absolutePath} sha256=${sha256(target)}")
                } else {
                    line("API26ACT_ACTIVITY DONE ok=false results=${target.absolutePath} sha256=")
                }
                runOnUiThread { finish() }
            }
        }
    }

    companion object {
        private const val LAUNCH_EXTRA = "API26ACT_LAUNCH_ID"
        private val LAUNCH_ID = Regex("[A-Za-z0-9._-]{1,64}")
    }
}
