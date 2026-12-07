package org.evsyukov.lists.wasmprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.database.sqlite.SQLiteDatabase;
import android.os.Bundle;
import android.os.SystemClock;
import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

public class Runner extends Instrumentation {
    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            var intent = new Intent(getTargetContext(), Probe.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            var activity = (Probe) startActivitySync(intent);
            String title = "";
            long deadline = SystemClock.elapsedRealtime() + 30_000;
            while (SystemClock.elapsedRealtime() < deadline) {
                var reply = new ArrayBlockingQueue<String>(1);
                runOnMainSync(() -> activity.view.evaluateJavascript("document.title", reply::add));
                title = reply.poll(2, TimeUnit.SECONDS);
                if ("\"PASS\"".equals(title) || (title != null && title.startsWith("\"FAIL:"))) break;
                SystemClock.sleep(200);
            }
            if (!"\"PASS\"".equals(title)) throw new IllegalStateException("Unexpected page status: " + title);
            rename(activity);
            result.putString("stream", "PASS: Go/WASM rename preparation in Android WebView\n");
            finish(Activity.RESULT_OK, result);
        } catch (Exception e) {
            result.putString("stream", "FAIL: " + e + "\n");
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    protected File database(Probe activity) throws Exception {
        var file = new File(activity.getNoBackupFilesDir(), "lists.sqlite");
        try (var input = activity.getAssets().open("lists.sqlite"); var output = new FileOutputStream(file)) {
            byte[] buf = new byte[8192];
            for (int n; (n = input.read(buf)) != -1;) output.write(buf, 0, n);
        }
        return file;
    }

    protected void verifyInApp(Probe activity, String id, String title) throws Exception {}

    private void rename(Probe activity) throws Exception {
        var file = database(activity);
        String id, title;
        try (var db = SQLiteDatabase.openDatabase(file.getPath(), null, SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING)) {
            db.beginTransactionNonExclusive();
            try {
                String device, last;
                try (var cursor = db.rawQuery("SELECT id,(SELECT value FROM meta WHERE key='device'),(SELECT max(stamp) FROM fields) FROM tasks WHERE title=?", new String[]{"Квартальный отчёт"})) {
                    if (!cursor.moveToFirst()) throw new IllegalStateException("No demo task");
                    id = cursor.getString(0);
                    device = cursor.getString(1);
                    last = cursor.getString(2);
                }
                var result = new ArrayBlockingQueue<String>(1);
                var args = new JSONArray().put("  Квартальный отчёт — native WASM  ").put(device).put(last).put(System.currentTimeMillis());
                runOnMainSync(() -> activity.view.evaluateJavascript("prepareRename(..." + args + ")", result::add));
                var change = new JSONArray(result.poll(5, TimeUnit.SECONDS));
                title = change.getString(0);
                String stamp = change.getString(1);
                if (!stamp.matches("[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}") || !stamp.endsWith("-" + device) || stamp.compareTo(last) <= 0) throw new IllegalStateException("Invalid stamp");
                try (var statement = db.compileStatement("UPDATE fields SET value=?,stamp=?,dirty=1 WHERE kind='task' AND field='title' AND id=?")) {
                    statement.bindString(1, JSONObject.quote(title));
                    statement.bindString(2, stamp);
                    statement.bindString(3, id);
                    if (statement.executeUpdateDelete() != 1) throw new IllegalStateException("No title register updated");
                }
                try (var statement = db.compileStatement("UPDATE tasks SET title=? WHERE id=?")) {
                    statement.bindString(1, title);
                    statement.bindString(2, id);
                    if (statement.executeUpdateDelete() != 1) throw new IllegalStateException("No projected title updated");
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
            try (var checkpoint = db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null)) {
                if (!checkpoint.moveToFirst() || checkpoint.getInt(0) != 0) throw new IllegalStateException("WAL checkpoint failed");
            }
        }
        verifyInApp(activity, id, title);
    }
}
