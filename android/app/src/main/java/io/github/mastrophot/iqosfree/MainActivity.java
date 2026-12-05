package io.github.mastrophot.iqosfree;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.WebViewAssetLoader;

public class MainActivity extends AppCompatActivity {

    private static final String APP_URL = "https://appassets.androidplatform.net/assets/www/index.html";
    private WebView webView;
    private boolean pageLoaded = false;
    private String pendingLaunchAction = "";
    private ValueCallback<Uri[]> filePathCallback;

    private final ActivityResultLauncher<Intent> fileChooserLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (filePathCallback == null) return;
                Uri[] results = null;
                if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
                    Uri dataUri = result.getData().getData();
                    if (dataUri != null) {
                        results = new Uri[]{dataUri};
                    }
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        extractWidgetIntent(getIntent());

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#05090E"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#05090E"));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.addJavascriptInterface(new AndroidWidgetBridge(getApplicationContext()), "AndroidWidgetBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null && !"appassets.androidplatform.net".equals(url.getHost())) {
                    try {
                        Intent external = new Intent(Intent.ACTION_VIEW, url);
                        startActivity(external);
                    } catch (Exception ignored) {
                    }
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                deliverPendingWidgetEvents();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView webView,
                    ValueCallback<Uri[]> filePathCb,
                    FileChooserParams fileChooserParams
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = filePathCb;
                try {
                    Intent chooser = fileChooserParams.createIntent();
                    fileChooserLauncher.launch(chooser);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }
        });

        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        setContentView(root);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && pageLoaded) {
                    webView.evaluateJavascript(
                            "(function(){var d=document.querySelector('dialog[open]');if(d){d.close();return 'closed';}return 'none';})()",
                            res -> {
                                if (res == null || !res.contains("closed")) {
                                    finish();
                                }
                            }
                    );
                } else {
                    finish();
                }
            }
        });

        webView.loadUrl(APP_URL);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        extractWidgetIntent(intent);
        if (pageLoaded) {
            deliverPendingWidgetEvents();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pageLoaded) {
            deliverPendingWidgetEvents();
        }
    }

    private void extractWidgetIntent(Intent intent) {
        if (intent == null) return;
        String act = intent.getStringExtra("widget_action");
        if (act != null && !act.isEmpty()) {
            pendingLaunchAction = act;
            intent.removeExtra("widget_action");
        }
    }

    private void deliverPendingWidgetEvents() {
        if (webView == null || !pageLoaded) return;
        SharedPreferences prefs = getSharedPreferences(IqosWidgetProvider.PREFS_NAME, Context.MODE_PRIVATE);
        int pendingUrges = prefs.getInt("pending_urges", 0);
        if (pendingUrges > 0) {
            prefs.edit().putInt("pending_urges", 0).apply();
        }

        String actionArg = pendingLaunchAction != null ? pendingLaunchAction : "";
        pendingLaunchAction = "";

        if (pendingUrges > 0 || "sos".equals(actionArg) || "urge_win".equals(actionArg)) {
            String safeAction = "sos".equals(actionArg) ? "sos" : ("urge_win".equals(actionArg) ? "urge_win" : "");
            String js = "window.consumeNativeWidgetActions && window.consumeNativeWidgetActions("
                    + pendingUrges + ", '" + safeAction + "');";
            webView.evaluateJavascript(js, null);
        }
    }

    public static class AndroidWidgetBridge {
        private final Context appContext;

        AndroidWidgetBridge(Context context) {
            this.appContext = context.getApplicationContext();
        }

        @JavascriptInterface
        public void syncState(String jsonSummary) {
            if (jsonSummary == null || jsonSummary.isEmpty()) return;
            IqosWidgetProvider.saveSummaryFromJson(appContext, jsonSummary);
        }

        @JavascriptInterface
        public int consumePendingUrges() {
            SharedPreferences prefs = appContext.getSharedPreferences(IqosWidgetProvider.PREFS_NAME, Context.MODE_PRIVATE);
            int count = prefs.getInt("pending_urges", 0);
            if (count > 0) {
                prefs.edit().putInt("pending_urges", 0).apply();
            }
            return count;
        }
    }
}
