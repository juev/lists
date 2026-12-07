package org.evsyukov.lists.wasmprobe;

import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.IOException;


public final class Probe extends Activity {
    private static final String PAGE = "https://appassets.androidplatform.net/probe.html";
    WebView view;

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


}
