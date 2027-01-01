package app.elevenex.phone;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.widget.TextView;

import org.json.JSONArray;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static app.elevenex.phone.PhoneChecks.check;

/** Test owner of a real Workspace in the resumed activity, independent of Connect enrollment. */
final class WorkspaceChecks implements Workspace.Events {
    private final PhoneChecks runner;
    private final MainActivity phone;
    private final CompletableFuture<Void> committed = new CompletableFuture<>();
    private final CompletableFuture<Void> returned = new CompletableFuture<>();
    private volatile String problem;
    private Workspace workspace;
    private WebView web;

    WorkspaceChecks(PhoneChecks runner, MainActivity phone) {
        this.runner = runner;
        this.phone = phone;
    }

    void run() throws Exception {
        clearSite();
        try (WorkspaceFixture fixture = new WorkspaceFixture(runner.getContext().getAssets()::open)) {
            try {
                runner.onUi(() -> {
                    ViewGroup parent = phone.findViewById(R.id.browser);
                    workspace = new Workspace(parent, fixture.machine(), new AttachmentPicker(phone), this);
                    web = (WebView) parent.getChildAt(0);
                    check(web.isAttachedToWindow() && web.isShown(), "Attached workspace");
                    // Set only this test WebView's hint before the production document starts.
                    web.setNetworkAvailable(false);
                    workspace.open(fixture.launch);
                });
                await(committed, fixture, "first WebView commit");
                tap(fixture, "ex-phone-desk [aria-label=\"Machine settings\"]", "Desk");
                tap(fixture, "ex-phone-machine a[href=\"/phone/machines\"][target=\"_top\"]", "Machine");
                await(returned, fixture, "native Machines interception");
                runner.onUi(() -> {
                    ViewGroup parent = phone.findViewById(R.id.browser);
                    check(fixture.machine().root().equals(web.getUrl()), "Single document");
                    check(!CookieManager.getInstance().hasCookies(), "No WebView cookies");
                    workspace.close();
                    check(parent.getChildCount() == 0 && !web.isAttachedToWindow(), "Workspace detached");
                    phone.chooseMachine();
                    TextView heading = phone.findViewById(R.id.heading);
                    check(heading.isShown() && phone.getString(R.string.machines).contentEquals(heading.getText()),
                            "Native Machines restored");
                });
            } finally {
                runner.onUi(() -> {
                    if (workspace != null) workspace.close();
                    phone.findViewById(R.id.native_page).setVisibility(View.VISIBLE);
                });
                clearSite();
            }
            fixture.verify();
            check(problem == null, problem);
        }
    }

    private void clearSite() throws Exception {
        CompletableFuture<Boolean> cleared = new CompletableFuture<>();
        runner.onUi(() -> Workspace.clearSite(phone, cleared::complete));
        check(cleared.get(5, TimeUnit.SECONDS), "WebView cleanup");
    }

    @Override public boolean interactive() {
        return committed.isDone() && !returned.isDone() && web.isShown() && phone.hasWindowFocus();
    }

    @Override public void ready() {
        if (committed.isDone()) {
            problem = "Duplicate WebView commit";
            return;
        }
        phone.findViewById(R.id.native_page).setVisibility(View.GONE);
        committed.complete(null);
    }

    @Override public void chooseMachine() {
        if (!interactive() || !returned.complete(null)) problem = "Unexpected return to Machines";
    }

    @Override public void reload() {
        problem = "Unexpected document reload";
    }

    @Override public void failed(Workspace.Failure reason, int status) {
        problem = "Workspace failure " + reason + " (" + status + ")";
    }

    private <T> T await(CompletableFuture<T> event, WorkspaceFixture fixture, String stage) throws Exception {
        long end = SystemClock.elapsedRealtime() + 25000;
        while (SystemClock.elapsedRealtime() < end) {
            fixture.checkRequests();
            check(problem == null, problem);
            try {
                return event.get(100, TimeUnit.MILLISECONDS);
            } catch (TimeoutException pending) {
                // Check parallel HTTP and lifecycle failures while waiting for the UI.
            }
        }
        throw new AssertionError("Timed out waiting for " + stage);
    }

    // Only read the page. Return a hit-tested point in viewport fractions, never HTML or storage values.
    private void tap(WorkspaceFixture fixture, String selector, String stage) throws Exception {
        String probe = """
                (() => {
                  if (navigator.onLine !== false) return 'online';
                  if ('elevenex' in window || 'Android' in window || window.webkit?.messageHandlers ||
                      document.cookie || localStorage.length || sessionStorage.length ||
                      location.pathname !== '/phone/' || location.search || location.hash ||
                      document.querySelector('ex-phone-pairing')) return 'boundary';
                  const page = document.querySelector('ex-phone-root[ng-version] ex-phone-shell .page:not([inert])');
                  const button = page?.querySelector('%s');
                  if (!button || !page.innerText.includes('Trial machine') ||
                      !document.querySelector('[data-tab="desk"] [aria-label="2 need attention"]') ||
                      document.querySelector('ex-phone-shell .notice') ||
                      document.querySelector('.page[inert]') ||
                      page.getAnimations().some(a => a.playState === 'running')) return null;
                  const nonce = document.querySelector('script[type=module]')?.nonce;
                  if (document.querySelector('meta[name=elevenex-connect]') || !nonce ||
                      document.querySelector('style[nonce]')?.nonce !== nonce) return 'boundary';
                  const r = button.getBoundingClientRect();
                  const x = r.x + r.width / 2, y = r.y + r.height / 2;
                  if (!r.width || !r.height || !button.contains(document.elementFromPoint(x, y))) return null;
                  return [x / innerWidth, y / innerHeight];
                })()
                """.replace("%s", selector);
        CompletableFuture<String> point = new CompletableFuture<>();
        Runnable inspect = new Runnable() {
            @Override public void run() {
                if (point.isDone()) return;
                web.evaluateJavascript(probe, value -> {
                    if (point.isDone()) return;
                    if ("\"online\"".equals(value)) problem = "Expected the test WebView to report offline";
                    else if ("\"boundary\"".equals(value)) problem = "Unexpected document, storage, bridge or nonce";
                    else if (value != null && value.startsWith("[") && interactive() && fixture.streamStarted()) {
                        // Wait for the compositor too, especially on a cold software-rendered guest.
                        web.postVisualStateCallback(1, new WebView.VisualStateCallback() {
                            @Override public void onComplete(long requestId) { point.complete(value); }
                        });
                        return;
                    }
                    if (problem == null) web.postOnAnimation(this);
                });
            }
        };
        runner.onUi(inspect);
        JSONArray position;
        try {
            position = new JSONArray(await(point, fixture, "Angular " + stage));
        } finally {
            point.cancel(false);
            runner.onUi(() -> web.removeCallbacks(inspect));
        }
        float x = (float) position.getDouble(0);
        float y = (float) position.getDouble(1);
        runner.onUi(() -> {
            check(interactive(), "Foreground WebView");
            long down = SystemClock.uptimeMillis();
            for (int action : new int[]{MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP}) {
                MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action,
                        x * web.getWidth(), y * web.getHeight(), 0);
                try {
                    event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                    check(web.dispatchTouchEvent(event), "WebView rejected touch");
                } finally {
                    event.recycle();
                }
            }
        });
    }
}
