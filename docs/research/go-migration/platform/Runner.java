package org.evsyukov.lists.wasmprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

public final class Runner extends Instrumentation {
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
            result.putString("stream", "PASS: Go/WASM rename preparation in Android WebView\n");
            finish(Activity.RESULT_OK, result);
        } catch (Exception e) {
            result.putString("stream", "FAIL: " + e + "\n");
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
