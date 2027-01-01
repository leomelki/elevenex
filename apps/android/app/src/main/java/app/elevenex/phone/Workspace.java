package app.elevenex.phone;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ClientCertRequest;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.HttpAuthHandler;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import static app.elevenex.phone.MachineOrigin.Navigation;

/** A single live workspace. Native operations are never exposed to page JavaScript. */
final class Workspace extends WebViewClient {
    enum Failure { NETWORK, TIMEOUT, CERTIFICATE, HTTP, BLOCKED, RENDERER, PROVIDER, CLEAR }

    interface Events {
        boolean interactive();
        void ready();
        void failed(Failure failure, int status);
        void chooseMachine();
        void reload();
    }

    private static final long TIMEOUT_MS = 25_000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable timeout = () -> fail(Failure.TIMEOUT, 0);
    private final Events events;
    private final AttachmentPicker attachments;
    private final WebView view;
    final MachineOrigin machine;
    private final LaunchRequest request = new LaunchRequest();
    private final AtomicReference<WebResourceResponse> document = new AtomicReference<>();
    private volatile boolean closed;
    private boolean crashed;
    private boolean ready;
    private boolean loading;
    private boolean foreground = true;

    Workspace(ViewGroup parent, MachineOrigin machine, AttachmentPicker attachments, Events events) {
        this.machine = machine;
        this.attachments = attachments;
        this.events = events;
        WebView.setWebContentsDebuggingEnabled(false);
        view = new WebView(parent.getContext());
        try {
            view.setBackgroundColor(parent.getContext().getColor(R.color.surface));
            view.setSaveEnabled(false);
            configure(view);
            view.setWebViewClient(this);
            view.setWebChromeClient(new Chrome());
            view.setDownloadListener((url, agent, disposition, type, length) -> blockedLink());
            parent.addView(view);
        } catch (RuntimeException unavailable) {
            parent.removeView(view);
            view.destroy();
            throw unavailable;
        }
    }

    @SuppressLint("SetJavaScriptEnabled") // Required by the same-origin workspace. No JS interfaces.
    private static void configure(WebView web) {
        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(false);
        settings.setSafeBrowsingEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        // No onCreateWindow implementation. A popup cannot replace the trusted top-level page.
        settings.setSupportMultipleWindows(true);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setDomStorageEnabled(true);
        settings.setJavaScriptEnabled(true);
        settings.setUserAgentString(settings.getUserAgentString() + " ElevenexPhone/1 ElevenexConnect/1");
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        ServiceWorkerWebSettings workers = ServiceWorkerController.getInstance().getServiceWorkerWebSettings();
        workers.setAllowContentAccess(false);
        workers.setAllowFileAccess(false);
        workers.setBlockNetworkLoads(true);
    }

    void open(String launch) {
        startTimeout();
        String agent = view.getSettings().getUserAgentString();
        new Thread(() -> {
            try {
                LaunchRequest.Document html = request.fetch(machine, launch, agent);
                main.post(() -> install(html, 0));
            } catch (IOException | RuntimeException unavailable) {
                main.post(() -> fail(Failure.NETWORK, 0));
            }
        }, "Elevenex launch").start();
    }

    private void install(LaunchRequest.Document html, int index) {
        if (closed) return;
        if (index < html.cookies().size()) {
            CookieManager.getInstance().setCookie(machine.root(), html.cookies().get(index), accepted -> {
                if (accepted) install(html, index + 1);
                else fail(Failure.BLOCKED, 0);
            });
            return;
        }
        document.set(new WebResourceResponse("text/html", "utf-8", 200, "OK",
                html.headers(), new ByteArrayInputStream(html.body())));
        view.loadUrl(machine.root());
    }

    void setForeground(boolean visible) {
        if (closed || foreground == visible) return;
        foreground = visible;
        if (visible) {
            view.onResume();
            if (loading) startTimeout();
        } else {
            // A hidden WebView may defer its visual commit until it is visible again.
            main.removeCallbacks(timeout);
            view.onPause();
        }
    }

    boolean back() {
        if (closed || !ready) return false;
        WebBackForwardList history = view.copyBackForwardList();
        int current = history.getCurrentIndex();
        for (int i = current - 1; i >= 0; i--) {
            String address = history.getItemAtIndex(i).getUrl();
            if (destination(address) == Navigation.WORKSPACE) {
                view.goBackOrForward(i - current);
                return true;
            }
        }
        return false;
    }

    @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
        if (closed) return true;
        Navigation action = machine.navigation(request.getUrl().toString(), request.isForMainFrame(),
                request.getMethod(), request.isRedirect());
        if (action == Navigation.WORKSPACE) return false;
        if (!request.isForMainFrame()) return true;
        if (action == Navigation.MACHINES && ready) {
            events.chooseMachine();
        } else if (request.isRedirect() || !ready) {
            fail(Failure.BLOCKED, 0);
        } else {
            blockedLink();
        }
        return true;
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
        // This runs off the UI thread, including for POSTs skipped by shouldOverrideUrlLoading.
        String address = request.getUrl().toString();
        boolean top = request.isForMainFrame();
        Navigation route = machine.navigation(address, top, request.getMethod(), request.isRedirect());
        if (!closed && route == Navigation.WORKSPACE) {
            if (!top) return null;
            if (address.equals(machine.root())) {
                WebResourceResponse shell = document.getAndSet(null);
                if (shell != null) return shell;
            }
        }
        if (top && !closed) main.post(() -> {
            if (closed) return;
            if (ready && route == Navigation.MACHINES) events.chooseMachine();
            else if (ready && route == Navigation.WORKSPACE) events.reload();
            else fail(Failure.BLOCKED, 0);
        });
        return new WebResourceResponse("text/plain", "utf-8", 403, "Blocked",
                Map.of("Cache-Control", "no-store"), new ByteArrayInputStream(new byte[0]));
    }

    @Override public void onPageStarted(WebView web, String url, Bitmap icon) {
        if (closed) return;
        attachments.cancel();
        if (destination(url) != Navigation.WORKSPACE) {
            web.stopLoading();
            fail(Failure.BLOCKED, 0);
        } else if (ready) {
            web.stopLoading();
            events.reload();
        } else {
            startTimeout();
        }
    }

    @Override public void doUpdateVisitedHistory(WebView web, String url, boolean reload) {
        if (closed) return;
        // Same-document task changes must not inherit another conversation's file selection.
        attachments.cancel();
        Navigation route = destination(url);
        if (route == Navigation.MACHINES && ready) {
            events.chooseMachine();
        } else if (route != Navigation.WORKSPACE) {
            fail(Failure.BLOCKED, 0);
        }
    }

    @Override public void onPageCommitVisible(WebView web, String url) {
        if (closed) return;
        if (document.get() != null || destination(url) != Navigation.WORKSPACE) {
            fail(Failure.BLOCKED, 0);
            return;
        }
        main.removeCallbacks(timeout);
        loading = false;
        ready = true;
        events.ready();
    }

    @Override public void onReceivedError(WebView web, WebResourceRequest request, WebResourceError error) {
        if (!request.isForMainFrame()) return;
        fail(error.getErrorCode() == ERROR_FAILED_SSL_HANDSHAKE
                ? Failure.CERTIFICATE : Failure.NETWORK, 0);
    }

    @Override public void onReceivedHttpError(WebView web, WebResourceRequest request,
                                              WebResourceResponse response) {
        if (request.isForMainFrame()) fail(Failure.HTTP, response.getStatusCode());
    }

    @Override public void onReceivedSslError(WebView web, SslErrorHandler handler, SslError error) {
        handler.cancel();
        fail(Failure.CERTIFICATE, 0);
    }

    @Override public void onReceivedClientCertRequest(WebView web, ClientCertRequest request) {
        request.cancel();
    }

    @Override public void onReceivedHttpAuthRequest(WebView web, HttpAuthHandler handler,
                                                    String host, String realm) {
        handler.cancel();
    }

    @Override public void onFormResubmission(WebView web, Message dontResend, Message resend) {
        dontResend.sendToTarget();
    }

    @Override public boolean onRenderProcessGone(WebView web, RenderProcessGoneDetail detail) {
        crashed = true;
        fail(Failure.RENDERER, 0);
        return true;
    }

    private Navigation destination(String address) {
        return machine.navigation(address, true, "GET", false);
    }

    private void startTimeout() {
        loading = true;
        main.removeCallbacks(timeout);
        if (foreground) main.postDelayed(timeout, TIMEOUT_MS);
    }

    private void blockedLink() {
        if (!closed && events.interactive()) {
            Toast.makeText(view.getContext(), R.string.blocked_link, Toast.LENGTH_SHORT).show();
        }
    }

    private void fail(Failure reason, int status) {
        if (!closed) events.failed(reason, status);
    }

    void close() {
        if (closed) return;
        closed = true;
        request.cancel();
        document.set(null);
        main.removeCallbacksAndMessages(null);
        attachments.cancel();
        if (view.getParent() instanceof ViewGroup parent) parent.removeView(view);
        if (!crashed) {
            view.stopLoading();
            view.setWebChromeClient(null);
            view.setDownloadListener(null);
        }
        view.destroy();
    }

    static void clearSite(Activity activity, Consumer<Boolean> complete) {
        // Framework WebView shares cookies across ports. Change owners only after deletion.
        WebView cleanup = new WebView(activity);
        try {
            cleanup.clearCache(true);
            cleanup.clearSslPreferences();
            WebStorage.getInstance().deleteAllData();
        } finally {
            cleanup.destroy();
        }
        CookieManager cookies = CookieManager.getInstance();
        cookies.removeAllCookies(removed -> complete.accept(!cookies.hasCookies()));
    }

    private final class Chrome extends WebChromeClient {
        // Default WebView dialogs are separate windows and do not inherit FLAG_SECURE.
        @Override public boolean onJsAlert(WebView web, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override public boolean onJsConfirm(WebView web, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override public boolean onJsPrompt(WebView web, String url, String message,
                                            String initial, JsPromptResult result) {
            result.cancel();
            return true;
        }

        @Override public boolean onJsBeforeUnload(WebView web, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override public void onPermissionRequest(PermissionRequest request) {
            request.deny();
        }

        @Override public void onGeolocationPermissionsShowPrompt(String origin,
                                                                 GeolocationPermissions.Callback callback) {
            callback.invoke(origin, false, false);
        }

        @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> callback,
                                                    FileChooserParams params) {
            if (closed || loading || !ready || !events.interactive() || !machine.owns(web.getUrl())) {
                callback.onReceiveValue(null);
                return true;
            }
            return attachments.open(callback, params);
        }
    }
}
