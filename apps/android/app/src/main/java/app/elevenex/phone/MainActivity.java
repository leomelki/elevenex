package app.elevenex.phone;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import static app.elevenex.phone.ConnectState.*;

public final class MainActivity extends Activity implements Workspace.Events, ConnectPages.HostActions {
    private static final String MACHINES = "app.elevenex.phone.MACHINES";
    private static final String NEXT_PICKER = "nextPicker";
    private enum Screen { CONNECT, PRIVACY, CONNECTING, WORKSPACE, ERROR, UNAVAILABLE }

    private PhoneWindow window;
    private DeviceLock deviceLock;
    private SharedPreferences preferences;
    private AttachmentPicker attachments;
    private SaveFiles files;
    private boolean exports;
    // Platform Activity request codes above the attachment picker's 16-bit range.
    private int nextPicker = 65536;
    private int saveNotice;
    private NetworkWatch network;
    private Workspace workspace;
    private ConnectPages pages;
    private ConnectClient client;
    private Device selected;
    private boolean opening;
    private AlertDialog dialog;
    private Screen screen;
    private Runnable back;
    private OnBackInvokedCallback backCallback;
    private boolean resumed;
    private boolean locked;
    private boolean requestMachines;
    private boolean online = true;
    private final Runnable serviceTimeout = this::unavailable;
    private final Runnable openTimeout = () -> failed(Workspace.Failure.TIMEOUT, 0);

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        window = new PhoneWindow(this, this::chooseMachine);
        deviceLock = new DeviceLock(this);
        preferences = getSharedPreferences("phone", MODE_PRIVATE);
        // Retire old hosts without ever navigating to them. Web storage is
        // scrubbed before every new session, including the first after upgrade.
        preferences.edit().remove("machines").remove("webOwner").remove("resume").remove("clearPending").apply();
        attachments = new AttachmentPicker(this);
        if (saved != null) nextPicker = saved.getInt(NEXT_PICKER, nextPicker);
        network = new NetworkWatch(this, this::networkChanged);
        locked = preferences.getBoolean("lock", false);
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        // A callback from a destroyed activity can arrive at its replacement.
        out.putInt(NEXT_PICKER, nextPicker);
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        loginVisibility(focused);
        if (files == null) return;
        if (focused) files.transfer.resume();
        else files.transfer.lostFocus();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!MACHINES.equals(intent.getAction())) return;
        requestMachines = true;
        if (unlocked()) reveal();
    }

    @Override protected void onStart() {
        super.onStart();
        network.start();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (locked) lockScreen(R.string.unlock_hint);
        else reveal();
        refresh();
    }

    @Override protected void onPause() {
        resumed = false;
        window.conceal();
        loginVisibility(false);
        if (files != null) files.transfer.pause();
        if (dialog != null) dialog.dismiss();
        if (workspace != null) workspace.setForeground(false);
        locked = preferences.getBoolean("lock", false);
        updateBack();
        super.onPause();
    }

    @Override protected void onStop() {
        network.stop();
        super.onStop();
    }

    @Override protected void onDestroy() {
        deviceLock.cancel();
        if (dialog != null) dialog.dismiss();
        stopClient();
        super.onDestroy();
    }

    private boolean unlocked() {
        return resumed && !locked && !isFinishing() && !isDestroyed();
    }

    @Override public boolean interactive() {
        return unlocked() && screen == Screen.WORKSPACE && workspace != null && files == null;
    }

    private void reveal() {
        if (!unlocked()) return;
        if (screen == null) startClient();
        if (requestMachines) {
            requestMachines = false;
            chooseMachine();
        }
        window.reveal();
        loginVisibility(hasWindowFocus());
        updateBack();
        if (workspace != null) {
            workspace.setForeground(files == null && (screen == Screen.WORKSPACE || screen == Screen.CONNECTING));
        }
        if (files != null) files.transfer.resume();
        if (saveNotice != 0) {
            notice(saveNotice);
            saveNotice = 0;
        }
        if (interactive()) attachments.deliver();
    }

    private void lockScreen(int detail) {
        window.conceal();
        PhonePage page = new PhonePage(window.shield, R.string.unlock_title,
                getText(detail), null, null);
        page.action(R.string.unlock, true, () -> deviceLock.verify(R.string.auth_title, () -> {
            locked = false;
            reveal();
            refresh();
        }, () -> lockScreen(R.string.auth_failed)));
        if (!deviceLock.available()) page.action(R.string.clear_data, false, this::confirmErase);
        page.show(window.shield, 0);
        updateBack();
    }

    @Override public void privacy() {
        Runnable leave = () -> {
            if (client == null) unavailable();
            else pages.show(-1);
        };
        PhonePage page = new PhonePage(window.nativePage, R.string.privacy,
                getText(R.string.privacy_hint), leave, null);
        boolean enabled = preferences.getBoolean("lock", false);
        page.privacy(enabled, deviceLock.available(), () ->
                deviceLock.verify(R.string.auth_change, () -> {
                    preferences.edit().putBoolean("lock", !enabled).apply();
                    locked = false;
                    if (screen == Screen.PRIVACY) privacy();
                    reveal();
                }, () -> notice(R.string.auth_failed)), this::confirmErase);
        show(Screen.PRIVACY, page, leave, screen == Screen.PRIVACY ? 0 : 1);
    }

    private void confirmErase() {
        confirm(R.string.clear_title, getString(R.string.clear_detail), R.string.clear, () -> {
            if (!getSystemService(ActivityManager.class).clearApplicationUserData()) {
                notice(R.string.clear_failed);
            }
        });
    }

    private void startClient() {
        if (!unlocked()) return;
        stopClient();
        pages = new ConnectPages(window.nativePage, this);
        pages.show(0);
        client = ((PhoneApplication) getApplication()).connect(this::event, this::unavailable);
        window.nativePage.postDelayed(serviceTimeout, 20000);
    }

    private void stopClient() {
        window.nativePage.removeCallbacks(serviceTimeout);
        if (pages != null) pages.detach();
        if (client != null) client.close();
        client = null;
        selected = null;
        discardWorkspace();
    }

    private void unavailable() {
        boolean failedLoginStore = client != null && client.storageFailed()
                && pages.state() != null && pages.state().phase() == Phase.SIGNING_IN;
        stopClient();
        pages = null;
        PhonePage page = new PhonePage(window.nativePage, failedLoginStore ? R.string.login_failed : R.string.unavailable,
                getText(failedLoginStore ? R.string.login_storage : R.string.unavailable_hint), null, this::privacy);
        page.action(R.string.retry, true, this::startClient);
        show(Screen.UNAVAILABLE, page, null, 0);
    }

    @Override public void present(PhonePage page, Runnable leave, int direction) {
        show(Screen.CONNECT, page, leave, direction);
    }

    private void loginVisibility(boolean focused) {
        if (pages != null) pages.visibility(unlocked() && screen == Screen.CONNECT, focused, online);
    }

    @Override public boolean loginVisible(String code, boolean visible) {
        if (client == null || pages.state().phase() != Phase.SIGNING_IN || !code.equals(pages.state().code())
                || visible && (!unlocked() || !hasWindowFocus() || screen != Screen.CONNECT)) return false;
        // Hiding must work even after onPause. Visibility has no acknowledgement
        // and must never arm the command watchdog or interrupt a pending claim.
        if (client.send(ConnectProtocol.loginVisible(code, visible))) return true;
        unavailable();
        return false;
    }

    @Override public boolean send(String command) {
        if (!unlocked() || client == null) return false;
        if (!client.send(command)) {
            unavailable();
            return false;
        }
        if (!ConnectProtocol.REFRESH.equals(command)) {
            window.nativePage.removeCallbacks(serviceTimeout);
            window.nativePage.postDelayed(serviceTimeout, 20000);
        }
        return true;
    }

    private void event(ConnectProtocol.Event event) {
        if (event instanceof ConnectProtocol.Export export) {
            exportEvent(export.value());
        } else if (event instanceof ConnectProtocol.State update) {
            ConnectState next = update.snapshot();
            ConnectState before = pages.state();
            if (!pages.update(next, screen == Screen.CONNECT)) return;
            window.nativePage.removeCallbacks(serviceTimeout);
            if (files != null && !next.canOpen(selected)) files.transfer.cancel();
            window.offline(!online || next.phase() == Phase.OFFLINE);
            if (selected == null) return;
            Device current = next.find(selected.id());
            if (next.phase() != Phase.ONLINE && next.phase() != Phase.OFFLINE
                    || !java.util.Objects.equals(before.account(), next.account())
                    || next.phase() == Phase.ONLINE && (current == null || !current.shared()
                    || !current.code().equals(selected.code()))) {
                chooseMachine();
            } else if (screen == Screen.CONNECTING && next.error()) {
                failed(Workspace.Failure.NETWORK, 0);
            }
        } else if (event instanceof ConnectProtocol.Browser handoff) {
            pages.browser(handoff.url(), screen == Screen.CONNECT);
        } else if (event instanceof ConnectProtocol.Launch launch) {
            if (opening && selected != null && selected.id().equals(launch.id())) launch(launch);
        } else if (event instanceof ConnectProtocol.Closed end) {
            if (selected == null || !selected.id().equals(end.id()) || !opening && workspace == null) return;
            opening = false;
            discardWorkspace();
            if (end.error()) failed(Workspace.Failure.NETWORK, 0);
            else chooseMachine();
        }
    }

    private boolean liveWorkspace() {
        return exports && unlocked() && screen == Screen.WORKSPACE && workspace != null
                && online && pages.state().canOpen(selected) && dialog == null;
    }

    private void exportEvent(ExportEvent event) {
        if (event instanceof ExportEvent.Offer offer) {
            if (files != null || !client.current(offer) || !liveWorkspace() || !hasWindowFocus()
                    || !offer.matches(selected.id(), workspace.machine) || nextPicker == Integer.MAX_VALUE) {
                if (files != null) files.transfer.cancel();
                client.send(SaveTransfer.cancellation(offer));
                return;
            }
            files = new SaveFiles(this, window, client, offer, nextPicker++, this::liveWorkspace, this::saveEnded);
            workspace.setForeground(false);
            files.show(selected.name());
        } else if (files != null) {
            files.transfer.event(event);
        }
    }

    private void saveEnded(SaveTransfer.Result result) {
        files = null;
        if (exports && screen == Screen.WORKSPACE && workspace != null) {
            window.showWorkspace(false);
            workspace.setForeground(unlocked());
        }
        saveNotice = switch (result) {
            case FAILED -> R.string.save_failed;
            case UNKNOWN -> R.string.save_unknown;
            case SAVED -> R.string.save_done;
            case CANCELLED -> 0;
        };
        if (saveNotice != 0 && unlocked()) {
            notice(saveNotice);
            saveNotice = 0;
        }
    }

    @Override public void chooseMachine() {
        if (client == null) return;
        if (!disconnect()) return;
        selected = null;
        pages.machines();
    }

    @Override public void open(Device device) {
        if (!unlocked() || client == null || !pages.state().canOpen(device)) {
            chooseMachine();
            return;
        }
        if (!disconnect()) return;
        selected = device;
        PhonePage page = new PhonePage(window.nativePage, R.string.connecting, null, null, null);
        page.connection(device.name(), true);
        page.action(R.string.choose_machine, false, this::chooseMachine);
        show(Screen.CONNECTING, page, this::chooseMachine, 1);
        window.nativePage.postDelayed(openTimeout, 30000);
        try {
            // Loopback cookies are shared across ports. No handle opens until
            // deletion completes, including after process death or a failed switch.
            Workspace.clearSite(this, done -> {
                if (isDestroyed() || isFinishing() || window.currentPage() != page) return;
                if (!done) failed(Workspace.Failure.CLEAR, 0);
                else if (!unlocked() || !pages.state().canOpen(device)) chooseMachine();
                else {
                    exports = SaveDocument.available(this);
                    if (client.send(ConnectProtocol.open(device, exports))) opening = true;
                    else unavailable();
                }
            });
        } catch (RuntimeException unavailable) {
            failed(Workspace.Failure.PROVIDER, 0);
        }
    }

    private void launch(ConnectProtocol.Launch launch) {
        window.nativePage.removeCallbacks(openTimeout);
        if (!unlocked() || !pages.state().canOpen(selected)) {
            chooseMachine();
            return;
        }
        try {
            workspace = new Workspace(window.browser, launch.origin(), attachments, this);
            opening = false;
            workspace.open(launch.launch());
        } catch (RuntimeException unavailable) {
            failed(Workspace.Failure.PROVIDER, 0);
        }
    }

    @Override public void ready() {
        if (screen != Screen.CONNECTING || workspace == null) return;
        screen = Screen.WORKSPACE;
        back = () -> {
            if (files != null) files.transfer.cancel();
            else if (workspace == null || !workspace.back()) chooseMachine();
        };
        window.showWorkspace(true);
        workspace.setForeground(unlocked());
        updateBack();
    }

    @Override public void reload() {
        if (interactive()) open(selected);
        else chooseMachine();
    }

    private void discardWorkspace() {
        exports = false;
        if (files != null) files.transfer.cancel();
        window.nativePage.removeCallbacks(openTimeout);
        opening = false;
        if (workspace != null) {
            workspace.close();
            workspace = null;
            try {
                Workspace.clearSite(this, ignored -> {});
            } catch (RuntimeException ignored) {
                // A failed cleanup still cannot bypass the next open's deletion barrier.
            }
        }
        attachments.cancel();
    }

    private boolean disconnect() {
        boolean active = opening || workspace != null;
        discardWorkspace();
        if (active && !client.send(ConnectProtocol.DISCONNECT)) {
            unavailable();
            return false;
        }
        return true;
    }

    @Override public void failed(Workspace.Failure failure, int status) {
        if (screen != Screen.CONNECTING && screen != Screen.WORKSPACE || !disconnect()) return;
        int detail = switch (failure) {
            case BLOCKED, CERTIFICATE -> R.string.navigation_help;
            case CLEAR -> R.string.clear_failed;
            case PROVIDER -> R.string.webview_help;
            case RENDERER -> R.string.renderer_help;
            case TIMEOUT -> R.string.timeout_help;
            default -> R.string.offline_help;
        };
        int heading = switch (failure) {
            case BLOCKED, CERTIFICATE -> R.string.navigation_title;
            case PROVIDER, RENDERER, CLEAR -> R.string.webview_title;
            default -> R.string.connection_failed;
        };
        PhonePage page = new PhonePage(window.nativePage, heading, getText(detail), null, null);
        page.connection(selected.name(), false);
        page.action(R.string.retry, true, () -> open(selected));
        page.action(R.string.choose_machine, false, this::chooseMachine);
        show(Screen.ERROR, page, this::chooseMachine, 0);
    }

    private void networkChanged(boolean connected) {
        boolean recovered = !online && connected;
        online = connected;
        loginVisibility(hasWindowFocus());
        if (!online && files != null) files.transfer.cancel();
        window.offline(!online || pages != null && pages.state() != null && pages.state().phase() == Phase.OFFLINE);
        if (recovered) refresh();
    }

    private void refresh() {
        if (client != null && unlocked() && online && pages.canRefresh()) {
            send(ConnectProtocol.REFRESH);
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode >= 65536) {
            if (files != null) files.result(requestCode, resultCode, data);
            return;
        }
        attachments.onResult(requestCode, resultCode, data);
        if (interactive()) attachments.deliver();
    }

    @Override public boolean browse(String url) {
        if (!unlocked() || !hasWindowFocus() || screen != Screen.CONNECT || !browserUrl(url)) return false;
        // Resolve an unrelated HTTPS origin first. A deep-link handler registered
        // just for Connect must never receive the browser capability.
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("https://example.invalid/"))
                .addCategory(Intent.CATEGORY_BROWSABLE);
        ResolveInfo browser = getPackageManager().resolveActivity(intent,
                PackageManager.MATCH_DEFAULT_ONLY | PackageManager.GET_RESOLVED_FILTER);
        if (browser != null && browser.activityInfo != null && browser.activityInfo.exported
                && browser.filter != null && browser.filter.countDataAuthorities() == 0) {
            try {
                startActivity(intent.setData(Uri.parse(url)).setClassName(
                        browser.activityInfo.packageName, browser.activityInfo.name));
                return true;
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                // Do not fall back to an arbitrary handler.
            }
        }
        notice(R.string.no_browser);
        return false;
    }

    private void confirm(int title, String detail, int positive, Runnable action) {
        if (!resumed || dialog != null) return;
        dialog = new AlertDialog.Builder(this).setTitle(title).setMessage(detail)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(positive, (d, which) -> action.run()).create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(d -> dialog = null);
        dialog.show();
    }

    private void notice(int message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    private void show(Screen next, PhonePage page, Runnable leave, int direction) {
        if (workspace != null) workspace.setForeground(false);
        window.show(page, screen == null ? 0 : direction);
        boolean changed = screen != next;
        screen = next;
        back = leave;
        updateBack();
        if (changed) loginVisibility(hasWindowFocus());
    }

    private void updateBack() {
        if (Build.VERSION.SDK_INT < 33) return;
        boolean intercept = unlocked() && back != null;
        OnBackInvokedDispatcher dispatcher = getOnBackInvokedDispatcher();
        if (intercept && backCallback == null) {
            backCallback = this::goBack;
            dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        } else if (!intercept && backCallback != null) {
            dispatcher.unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
        }
    }

    private void goBack() {
        if (unlocked() && back != null) back.run();
    }

    // Framework fallback for API 30–32. updateBack registers predictive Back on newer Android.
    @SuppressLint("GestureBackNavigation")
    @Override public void onBackPressed() {
        if (unlocked() && back != null) goBack();
        else super.onBackPressed();
    }

    @Override public boolean onKeyShortcut(int keyCode, KeyEvent event) {
        if (interactive() && keyCode == KeyEvent.KEYCODE_M && event.hasModifiers(KeyEvent.META_CTRL_ON)) {
            chooseMachine();
            return true;
        }
        return super.onKeyShortcut(keyCode, event);
    }

    @Override public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_ESCAPE && unlocked() && (screen != Screen.WORKSPACE || files != null)
                && back != null) {
            goBack();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }
}
