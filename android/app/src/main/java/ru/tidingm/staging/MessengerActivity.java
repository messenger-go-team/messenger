package ru.tidingm.staging;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.RenderProcessGoneDetail;
import android.content.pm.PackageInfo;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

public final class MessengerActivity extends Activity {
    private static final String HOST = "staging.tidingm.ru";
    private static final String PREFIX = "/android-pilot/";
    private static final Uri ORIGIN = Uri.parse("https://" + HOST);
    private static final String START = ORIGIN.toString() + PREFIX;
    private static final String BACK_SCRIPT = "!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))";
    private static final String ROUTE_KEY = "bundled-route";
    private static final int PICK = 19;
    private final Set<String> bundled = new HashSet<>();
    private WebView web;
    private AttachmentSaver saver;
    private String lastRoute = START;
    private int rendererRestarts;
    private boolean askingBack;
    private int backSequence;
    private boolean clearHistoryAtHome;
    private ValueCallback<Uri[]> pendingChooser;

    private static boolean isPilot(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost())
                && (uri.getPort() == -1 || uri.getPort() == 443)
                && uri.getUserInfo() == null && uri.getEncodedPath() != null
                && (uri.getEncodedPath().startsWith(PREFIX) || uri.getEncodedPath().equals("/android-pilot"));
    }

    private static String pilotRelative(Uri uri) {
        String path = uri.getEncodedPath();
        return path.startsWith(PREFIX) ? path.substring(PREFIX.length()) : "";
    }

    private static String safeRoute(String candidate) {
        if (candidate == null) return START;
        Uri uri = Uri.parse(candidate);
        if (!isPilot(uri)) return START;
        // Never restore query/fragment, auth workflows, external URLs or page contents.
        String route = pilotRelative(uri);
        if (route.equals("contacts") || route.equals("later") || route.equals("profile")
                || route.matches("chats/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")) {
            return START + route;
        }
        return START;
    }

    private static String assetMime(String name) {
        if (name.endsWith(".js")) return "application/javascript";
        if (name.endsWith(".css")) return "text/css";
        if (name.endsWith(".woff2")) return "font/woff2";
        if (name.endsWith(".png")) return "image/png";
        if (name.endsWith(".svg")) return "image/svg+xml";
        return null;
    }

    private static WebResourceResponse error(int code, String label) {
        return new WebResourceResponse("text/plain", "UTF-8", code, label,
                new HashMap<>(), new ByteArrayInputStream(label.getBytes(StandardCharsets.UTF_8)));
    }

    @SuppressWarnings("deprecation")
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        lastRoute = safeRoute(state == null ? null : state.getString(ROUTE_KEY));
        if (!supportedWebView()) {
            showStatus("Нужен Android System WebView 111 или новее.", false);
            return;
        }
        saver = new AttachmentSaver(this);
        try {
            bundled.addAll(Arrays.asList(getAssets().list("tiding/assets")));
        } catch (IOException ignored) { }
        mountWebView();
    }

    private static boolean supportedWebView() {
        PackageInfo info = WebView.getCurrentWebViewPackage();
        try {
            return info != null && Integer.parseInt(info.versionName.substring(0, info.versionName.indexOf('.'))) >= 111;
        } catch (RuntimeException badVersion) {
            return false;
        }
    }

    private void showStatus(String message, boolean recoverable) {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(android.view.Gravity.CENTER);
        root.setPadding(24, 24, 24, 24);
        root.setBackgroundColor(Color.rgb(248, 250, 252));
        TextView text = new TextView(this);
        text.setText(message);
        root.addView(text);
        if (recoverable) {
            Button retry = new Button(this);
            retry.setText("Повторить");
            retry.setOnClickListener(v -> {
                rendererRestarts = 0;
                mountWebView();
            });
            root.addView(retry);
        }
        setContentView(root);
    }

    @SuppressWarnings("deprecation")
    private void mountWebView() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(248, 250, 252));
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().getDecorView().post(() -> {
                android.view.WindowInsetsController controller = getWindow().getInsetsController();
                if (controller != null) {
                    int flags = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    controller.setSystemBarsAppearance(flags, flags);
                }
            });
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
            root.setOnApplyWindowInsetsListener((v, wi) -> {
                Insets bars = wi.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = wi.getInsets(WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                return WindowInsets.CONSUMED;
            });
        } else {
            getWindow().setStatusBarColor(Color.rgb(248, 250, 252));
            getWindow().setNavigationBarColor(Color.rgb(248, 250, 252));
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(248, 250, 252));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);

        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (view == web) {
                    saver.disconnect();
                    backSequence++;
                    askingBack = false;
                }
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (view != web || url == null || !isPilot(Uri.parse(url))) return;
                String current = view.getUrl();
                // React may have replaced / with /login before the initial document finishes.
                if (current == null || !isPilot(Uri.parse(current))) return;
                if (clearHistoryAtHome && pilotRelative(Uri.parse(current)).isEmpty()) {
                    clearHistoryAtHome = false;
                    view.clearHistory();
                }
                saver.connect(view, ORIGIN);
            }

            @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
                if (view == web) lastRoute = safeRoute(url);
            }

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (view != web) return true;
                saver.disconnect();
                closeChooser();
                askingBack = false;
                dropWebView();
                if (isFinishing() || isDestroyed()) return true;
                if (rendererRestarts++ == 0) mountWebView();
                else showStatus("Не удалось восстановить Tiding.", true);
                return true;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest q) {
                // In-app top-level navigation is pinned to the local UI. REST/WS are unaffected.
                return !q.isForMainFrame() || !isPilot(q.getUrl());
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView w, WebResourceRequest q) {
                Uri uri = q.getUrl();
                if (!isPilot(uri)) {
                    // API is handled by WebView over the real TLS connection, never by the app.
                    // Block even a redirect that would otherwise navigate the top-level document.
                    return q.isForMainFrame() ? error(403, "Navigation denied") : null;
                }
                if (!"GET".equals(q.getMethod())) return error(405, "Method not allowed");
                String relative = pilotRelative(uri);
                try {
                    Map<String, String> headers = new HashMap<>();
                    headers.put("X-Content-Type-Options", "nosniff");
                    if (q.isForMainFrame() && relative.matches("[a-zA-Z0-9/_-]*")) {
                        headers.put("Cache-Control", "no-store");
                        headers.put("Content-Security-Policy",
                                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                                + "font-src 'self'; img-src 'self' blob: data:; connect-src 'self' wss://" + HOST
                                + "; object-src 'none'; base-uri 'none'; form-action 'none'; "
                                + "frame-ancestors 'none'; worker-src 'none'");
                        return new WebResourceResponse("text/html", "UTF-8", 200, "OK",
                                headers, getAssets().open("tiding/index.html"));
                    }
                    if (relative.startsWith("assets/")) {
                        String name = relative.substring("assets/".length());
                        String mime = assetMime(name);
                        if (mime != null && bundled.contains(name)) {
                            headers.put("Cache-Control", "no-store");
                            String enc = mime.startsWith("text/") || mime.endsWith("javascript") ? "UTF-8" : null;
                            return new WebResourceResponse(mime, enc, 200, "OK",
                                    headers, getAssets().open("tiding/assets/" + name));
                        }
                    }
                } catch (IOException ignored) { }
                return error(404, "Asset not found");
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView w, ValueCallback<Uri[]> result,
                    FileChooserParams params) {
                if (w != web || w.getUrl() == null || !isPilot(Uri.parse(w.getUrl()))
                        || params.getMode() == FileChooserParams.MODE_SAVE) return false;
                closeChooser();
                pendingChooser = result;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                String[] types = Arrays.stream(params.getAcceptTypes())
                        .filter(type -> type.contains("/") && !type.contains(","))
                        .toArray(String[]::new);
                if (types.length == 1) i.setType(types[0]);
                else if (types.length > 1) i.putExtra(Intent.EXTRA_MIME_TYPES, types);
                try {
                    startActivityForResult(i, PICK);
                } catch (android.content.ActivityNotFoundException e) {
                    pendingChooser.onReceiveValue(null);
                    pendingChooser = null;
                }
                return true;
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        web.loadUrl(safeRoute(lastRoute));
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent intent) {
        super.onActivityResult(requestCode, resultCode, intent);
        if (requestCode == AttachmentSaver.REQUEST) {
            if (saver != null) saver.onResult(resultCode, intent);
            return;
        }
        if (requestCode != PICK || pendingChooser == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && intent != null) {
            if (intent.getClipData() != null) {
                int size = intent.getClipData().getItemCount();
                result = new Uri[size];
                for (int j = 0; j < size; j++) result[j] = intent.getClipData().getItemAt(j).getUri();
            } else if (intent.getData() != null) {
                result = new Uri[] { intent.getData() };
            }
            if (result != null)
                for (Uri uri : result)
                    if (uri == null || !"content".equals(uri.getScheme())) { result = null; break; }
        }
        pendingChooser.onReceiveValue(result);
        pendingChooser = null;
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        WebView view = web;
        String url = view == null ? null : view.getUrl();
        if (url == null || !isPilot(Uri.parse(url))) {
            navigateBack(view);
            return;
        }
        if (askingBack) return;
        askingBack = true;
        final int request = ++backSequence;
        view.evaluateJavascript(BACK_SCRIPT, consumed -> {
            if (view != web || request != backSequence) return;
            askingBack = false;
            if (!"true".equals(consumed)) navigateBack(view);
        });
        // Do not turn a hung document into an accidental route change.
        view.postDelayed(() -> {
            if (view == web && request == backSequence) {
                backSequence++;
                askingBack = false;
            }
        }, 800);
    }

    @SuppressWarnings("deprecation")
    private void navigateBack(WebView view) {
        if (view != null && view.canGoBack()) view.goBack();
        else if (view != null && !START.equals(safeRoute(view.getUrl()))) {
            clearHistoryAtHome = true;
            view.loadUrl(START);
        } else super.onBackPressed();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString(ROUTE_KEY, safeRoute(web == null ? lastRoute : web.getUrl()));
    }

    @Override protected void onPause() {
        if (web != null) web.onPause();
        if (web != null) CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    private void closeChooser() {
        if (pendingChooser != null) pendingChooser.onReceiveValue(null);
        pendingChooser = null;
    }

    private void dropWebView() {
        WebView old = web;
        web = null;
        if (old == null) return;
        if (old.getParent() instanceof android.view.ViewGroup)
            ((android.view.ViewGroup) old.getParent()).removeView(old);
        old.destroy();
    }

    @Override protected void onDestroy() {
        closeChooser();
        if (saver != null) saver.destroy();
        dropWebView();
        super.onDestroy();
    }
}
