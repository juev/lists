package org.evsyukov.lists.wasmprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;

public final class Probe extends Activity {
    private static final String PAGE = "https://appassets.androidplatform.net/probe.html";
    private WebView view;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        view = new WebView(this);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        view.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                if (PAGE.equals(request.getUrl().toString())) {
                    try {
                        return new WebResourceResponse("text/html", "UTF-8", getAssets().open("probe.html"));
                    } catch (IOException e) {
                        throw new IllegalStateException(e);
                    }
                }
                return new WebResourceResponse("text/plain", "UTF-8", null);
            }
        });
        setContentView(view);
        view.loadUrl(PAGE);
    }

    public static final class Runner extends Instrumentation {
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
}
