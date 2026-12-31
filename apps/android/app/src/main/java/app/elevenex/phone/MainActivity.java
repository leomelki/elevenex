package app.elevenex.phone;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.util.List;

public final class MainActivity extends Activity implements Workspace.Events {
    private static final String MACHINES = "app.elevenex.phone.MACHINES";
    private static final int REQUEST_NETWORK = 1;
    private enum Screen { MACHINES, ADD, PRIVACY, CONNECTING, WORKSPACE, ERROR, CLEARING }

    private PhoneWindow window;
    private DeviceLock deviceLock;
    private MachineStore store;
    private AttachmentPicker attachments;
    private NetworkWatch network;
    private Workspace workspace;
    private MachineOrigin attempted;
    private AlertDialog dialog;
    private Screen screen;
    private Runnable back;
    private OnBackInvokedCallback backCallback;
    private boolean resumed;
    private boolean locked;
    private boolean requestMachines;
    private boolean online = true;
    private boolean retryWhenOnline;
    private boolean networkDenied;
    private MachineOrigin pendingOpen;
    private Runnable clearTimeout;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        window = new PhoneWindow(this, this::chooseMachine);
        deviceLock = new DeviceLock(this);
        store = new MachineStore(getSharedPreferences("phone", MODE_PRIVATE));
        attachments = new AttachmentPicker(this);
        network = new NetworkWatch(this, this::networkChanged);
        locked = store.lockEnabled();
        requestMachines = saved == null && MACHINES.equals(getIntent().getAction());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!MACHINES.equals(intent.getAction())) return;
        requestMachines = true;
        if (unlocked() && screen != Screen.CLEARING) reveal();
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
    }

    @Override protected void onPause() {
        resumed = false;
        window.conceal();
        if (dialog != null) dialog.dismiss();
        if (workspace != null) workspace.setForeground(false);
        locked = store.lockEnabled();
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
        closeWorkspace();
        if (clearTimeout != null) window.nativePage.removeCallbacks(clearTimeout);
        super.onDestroy();
    }

    private boolean unlocked() {
        return resumed && !locked && !isFinishing() && !isDestroyed();
    }

    @Override public boolean interactive() {
        return unlocked() && screen == Screen.WORKSPACE && workspace != null;
    }

    private void reveal() {
        if (!unlocked()) return;
        if (screen == null && store.needsClear()) {
            eraseSite(null);
        } else if (requestMachines && (screen != Screen.CLEARING || !store.needsClear())) {
            requestMachines = false;
            pendingOpen = null;
            machines(false);
        } else if (pendingOpen != null) {
            MachineOrigin selected = pendingOpen;
            pendingOpen = null;
            connect(selected);
        } else if (screen == null) {
            MachineOrigin last = store.returningMachine();
            if (last == null) machines(false);
            else connect(last);
        }
        window.reveal();
        updateBack();
        if (workspace != null) {
            workspace.setForeground(screen == Screen.WORKSPACE || screen == Screen.CONNECTING);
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
        }, () -> lockScreen(R.string.auth_failed)));
        if (!deviceLock.available()) page.action(R.string.clear_data, false, this::confirmErase);
        page.show(window.shield, 0);
        updateBack();
    }

    /** Keep an unfinished address or scroll position in memory only while its child page is open. */
    private Runnable backToCurrentPage() {
        PhonePage previous = window.currentPage();
        Screen previousScreen = screen;
        Runnable previousBack = back;
        return () -> show(previousScreen, previous, previousBack, -1);
    }

    private void privacy() {
        Runnable leave = screen == Screen.PRIVACY ? back : backToCurrentPage();
        PhonePage page = new PhonePage(window.nativePage, R.string.privacy,
                getText(R.string.privacy_hint), leave, null);
        boolean enabled = store.lockEnabled();
        page.privacy(enabled, deviceLock.available(), () ->
                deviceLock.verify(R.string.auth_change, () -> {
                    store.setLock(!enabled);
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

    @Override public void chooseMachine() {
        if (screen == Screen.WORKSPACE) machines(true);
    }

    private void machines(boolean returnToPage) {
        store.setReturnToWorkspace(false);
        attachments.cancel();
        if (workspace != null && !workspace.isReady()) closeWorkspace();
        List<MachineOrigin> saved = store.machines();
        if (saved.isEmpty()) {
            addMachine(null);
            return;
        }
        Runnable leave = returnToPage && workspace != null ? this::showWorkspace : null;
        boolean full = saved.size() == MachineStore.LIMIT;
        PhonePage page = new PhonePage(window.nativePage, R.string.machines,
                getText(full ? R.string.machines_full : R.string.machines_hint), leave, this::privacy);
        MachineOrigin last = store.owner();
        for (MachineOrigin machine : saved) {
            int label = workspace != null && machine.equals(workspace.machine)
                    ? R.string.continue_session : machine.equals(last)
                    ? R.string.last_machine : R.string.open_machine;
            page.machine(machine, label, () -> open(machine), () -> remove(machine));
        }
        if (!full) page.action(R.string.add_machine, true, () -> addMachine(null));
        show(Screen.MACHINES, page, leave, -1);
    }

    private void addMachine(MachineOrigin suggested) {
        Runnable leave = store.machines().isEmpty() ? null : backToCurrentPage();
        PhonePage page = new PhonePage(window.nativePage, R.string.connect_title,
                getText(R.string.connect_hint), leave, leave == null ? this::privacy : null);
        page.form(suggested, machine -> open(machine, suggested != null));
        show(Screen.ADD, page, leave, 1);
    }

    private void open(MachineOrigin machine) {
        open(machine, false);
    }

    private void open(MachineOrigin machine, boolean replaceAddress) {
        if (!unlocked() || screen == Screen.CLEARING || screen == Screen.CONNECTING) return;
        if (workspace != null && workspace.isReady() && workspace.machine.equals(machine)) {
            showWorkspace();
            return;
        }
        MachineOrigin previous = store.owner();
        if (previous != null && !previous.equals(machine)) {
            confirm(replaceAddress ? R.string.replace_title : R.string.switch_title,
                    getString(replaceAddress ? R.string.replace_detail : R.string.switch_detail,
                            machine.authority, previous.authority), R.string.switch_machine, () -> {
                        store.disconnect(previous, replaceAddress);
                        eraseSite(machine);
                    });
        } else if (store.needsClear()) {
            eraseSite(machine);
        } else {
            connect(machine);
        }
    }

    private void remove(MachineOrigin machine) {
        boolean active = machine.equals(store.owner());
        String detail = getString(active ? R.string.remove_active : R.string.remove_detail,
                machine.authority);
        confirm(R.string.remove_title, detail, R.string.remove, () -> {
            store.disconnect(machine, true);
            if (active) eraseSite(null);
            else machines(back != null);
        });
    }

    private void eraseSite(MachineOrigin next) {
        closeWorkspace();
        attempted = null;
        pendingOpen = null;
        PhonePage page = new PhonePage(window.nativePage, R.string.clearing, null, null, null);
        show(Screen.CLEARING, page, null, 0);
        clearTimeout = () -> failed(Workspace.Failure.CLEAR, 0);
        window.nativePage.postDelayed(clearTimeout, 10_000);
        try {
            Workspace.clearSite(this, done -> {
                if (isDestroyed() || isFinishing() || window.currentPage() != page) return;
                window.nativePage.removeCallbacks(clearTimeout);
                clearTimeout = null;
                if (!done) {
                    failed(Workspace.Failure.CLEAR, 0);
                    return;
                }
                store.cleared();
                pendingOpen = next;
                if (next == null) requestMachines = true;
                reveal();
            });
        } catch (RuntimeException unavailable) {
            window.nativePage.removeCallbacks(clearTimeout);
            clearTimeout = null;
            failed(Workspace.Failure.CLEAR, 0);
        }
    }

    private void connect(MachineOrigin machine) {
        closeWorkspace();
        attempted = machine;
        store.select(machine);
        Runnable leave = () -> machines(false);
        PhonePage page = new PhonePage(window.nativePage, R.string.connecting, null, null, null);
        page.connection(machine, true);
        page.action(R.string.choose_machine, false, leave);
        show(Screen.CONNECTING, page, leave, 1);
        try {
            workspace = new Workspace(window.browser, machine, attachments, this);
            workspace.open();
        } catch (RuntimeException unavailable) {
            // A disabled or missing WebView must never prevent access to native controls.
            failed(Workspace.Failure.PROVIDER, 0);
        }
    }

    @Override public void ready() {
        if (screen == Screen.CONNECTING) showWorkspace();
    }

    private void showWorkspace() {
        if (workspace == null || !workspace.isReady()) {
            machines(false);
            return;
        }
        store.setReturnToWorkspace(true);
        screen = Screen.WORKSPACE;
        back = () -> {
            if (workspace == null || !workspace.back()) machines(false);
        };
        window.showWorkspace();
        workspace.setForeground(unlocked());
        updateBack();
    }

    private void closeWorkspace() {
        if (workspace != null) workspace.close();
        workspace = null;
        attachments.cancel();
    }

    @Override public void failed(Workspace.Failure failure, int status) {
        closeWorkspace();
        store.setReturnToWorkspace(false);
        if (screen != Screen.CONNECTING && screen != Screen.WORKSPACE && screen != Screen.CLEARING
                && screen != Screen.ERROR) {
            if (screen == Screen.MACHINES) machines(false);
            return;
        }
        int title = switch (failure) {
            case CERTIFICATE -> R.string.certificate_title;
            case BLOCKED -> R.string.navigation_title;
            case PROVIDER, RENDERER, CLEAR -> R.string.webview_title;
            default -> R.string.connection_failed;
        };
        CharSequence detail = switch (failure) {
            case CERTIFICATE -> getText(R.string.certificate_help);
            case BLOCKED -> getText(R.string.navigation_help);
            case PROVIDER -> getText(R.string.webview_help);
            case RENDERER -> getText(R.string.renderer_help);
            case TIMEOUT -> getText(R.string.timeout_help);
            case CLEAR -> getText(R.string.clear_failed);
            case HTTP -> getString(R.string.server_error, status);
            case NETWORK -> getText(R.string.offline_help);
        };
        boolean networkFailure = failure == Workspace.Failure.NETWORK || failure == Workspace.Failure.TIMEOUT;
        retryWhenOnline = networkFailure && !online;
        Runnable leave = () -> machines(false);
        PhonePage page = new PhonePage(window.nativePage, title, detail, null, null);
        if (failure != Workspace.Failure.CLEAR) {
            page.connection(attempted, false);
            page.action(R.string.retry, true, () -> open(attempted));
            page.action(R.string.change_address, false, () -> addMachine(attempted));
        } else {
            page.action(R.string.clear_data, false, this::confirmErase);
        }
        page.action(R.string.choose_machine, failure == Workspace.Failure.CLEAR, leave);
        if (networkFailure && Build.VERSION.SDK_INT >= 37 &&
                checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED) {
            page.localNetworkHelp(networkDenied, () -> requestPermissions(
                    new String[]{Manifest.permission.ACCESS_LOCAL_NETWORK}, REQUEST_NETWORK));
        }
        show(Screen.ERROR, page, leave, 0);
    }

    private void networkChanged(boolean connected) {
        online = connected;
        window.offline(!online);
        if (online && retryWhenOnline && screen == Screen.ERROR) {
            retryWhenOnline = false;
            retryOnReturn();
        }
    }

    private void retryOnReturn() {
        if (unlocked()) open(attempted);
        else pendingOpen = attempted;
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != REQUEST_NETWORK || screen != Screen.ERROR || attempted == null) return;
        networkDenied = results.length != 1 || results[0] != PackageManager.PERMISSION_GRANTED;
        if (networkDenied) failed(Workspace.Failure.NETWORK, 0);
        else retryOnReturn();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        attachments.onResult(requestCode, resultCode, data);
        if (interactive()) attachments.deliver();
    }

    @Override public void external(Uri uri) {
        if (!interactive()) return;
        Workspace source = workspace;
        confirm(R.string.open_browser, getString(R.string.browser_detail, uri.getAuthority()),
                R.string.open, () -> {
                    if (!interactive() || workspace != source) return;
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri.normalizeScheme())
                                .addCategory(Intent.CATEGORY_BROWSABLE));
                    } catch (ActivityNotFoundException | SecurityException unavailable) {
                        notice(R.string.no_browser);
                    }
                });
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
        screen = next;
        back = leave;
        updateBack();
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
        if (keyCode == KeyEvent.KEYCODE_ESCAPE && unlocked() && screen != Screen.WORKSPACE && back != null) {
            goBack();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }
}
