package app.elevenex.phone;

import android.content.Context;
import android.view.ViewGroup;
import android.widget.Button;

import java.util.Objects;

import static app.elevenex.phone.ConnectState.*;

/** Native account navigation. Replies may change the directory while a review is open. */
final class ConnectPages {
    interface HostActions {
        void present(PhonePage page, Runnable back, int direction);
        void privacy();
        void open(Device device);
        boolean send(String command);
        boolean browse(String url);
        boolean loginVisible(String code, boolean visible);
    }

    private enum Login {
        INACTIVE(R.string.login_interrupted, 0),
        PREPARING(R.string.browser_hint, R.string.browser_step),
        LAUNCHED(R.string.browser_wait, R.string.browser_return),
        AWAY(R.string.browser_wait, R.string.browser_return),
        OFFLINE(R.string.login_offline, R.string.login_reconnect),
        CHECKING(R.string.checking_login, R.string.checking_hint);

        final int hint;
        final int detail;

        Login(int hint, int detail) {
            this.hint = hint;
            this.detail = detail;
        }
    }

    private final ViewGroup parent;
    private final Context context;
    private final HostActions actions;
    private PhonePage current;
    private ConnectState state;
    private boolean account;
    private boolean signOut;
    private Review review;
    private boolean working;
    private Login login = Login.INACTIVE;
    private String browser;
    private boolean cancelling;
    private boolean foreground;
    private boolean online;

    ConnectPages(ViewGroup parent, HostActions actions) {
        this.parent = parent;
        this.context = parent.getContext();
        this.actions = actions;
    }

    ConnectState state() {
        return state;
    }

    void detach() {
        current = null;
        login = Login.INACTIVE;
        browser = null;
    }

    boolean canRefresh() {
        return !cancelling && state != null && state.phase() != Phase.SIGNED_OUT && state.phase() != Phase.SIGNING_IN;
    }

    void browser(String url, boolean visible) {
        if (login != Login.PREPARING || browser != null || !browserUrl(url)) return;
        browser = url;
        if (visible && state.phase() == Phase.SIGNING_IN) show(0);
    }

    // Wait for a real foreground transition after startActivity, or an explicit
    // check for browsers that leave us resumed. Network changes alone cannot arm it.
    void visibility(boolean unlocked, boolean focused, boolean connected) {
        foreground = unlocked && focused;
        online = connected;
        if (!foreground) {
            if ((login == Login.LAUNCHED || login == Login.CHECKING)
                    && actions.loginVisible(state.code(), false)) login = Login.AWAY;
        } else if (login == Login.AWAY || login == Login.OFFLINE && online) {
            checkLogin();
        } else if (login == Login.CHECKING && !online && actions.loginVisible(state.code(), false)) {
            login = Login.OFFLINE;
            show(0);
        }
    }

    private void checkLogin() {
        if (!foreground) return;
        if (online && !actions.loginVisible(state.code(), true)) return;
        login = online ? Login.CHECKING : Login.OFFLINE;
        show(0);
    }

    boolean update(ConnectState next, boolean visible) {
        // A state already posted by the worker can race sign-out. Only the
        // signed-out acknowledgement may re-enable controls or end its timeout.
        if (cancelling && next.phase() != Phase.SIGNED_OUT) return false;
        if (next.phase() == Phase.SIGNING_IN && login == Login.INACTIVE) return false;
        cancelling = false;
        ConnectState previous = state;
        state = next;
        boolean replaced = previous != null && previous.phase() == Phase.SIGNING_IN
                && (previous.code() != null && !previous.code().equals(next.code())
                || !Objects.equals(previous.account(), next.account()));
        if (next.phase() != Phase.SIGNING_IN || replaced) {
            login = Login.INACTIVE;
            browser = null;
        }
        if (!working && next.equals(previous)) return true;
        working = false;
        if (next.phase() != Phase.ONLINE && next.phase() != Phase.OFFLINE
                || previous != null && !Objects.equals(previous.account(), next.account())) {
            account = false;
            signOut = false;
        }
        if (review != null && !review.valid(next)) review = null;
        if (visible) show(previous == null || next.phase() == previous.phase() ? 0
                : next.phase() == Phase.SIGNED_OUT ? -1 : 1);
        return true;
    }

    void machines() {
        account = false;
        signOut = false;
        review = null;
        show(-1);
    }

    private void devices() {
        review = null;
        signOut = false;
        account = true;
        show(1);
    }

    private boolean submit(String command) {
        if (working || !actions.send(command)) return false;
        working = true;
        current.waiting();
        return true;
    }

    private void cancelLogin(PhonePage page) {
        if (page != current || (state.phase() != Phase.SIGNING_IN && state.phase() != Phase.PENDING)) return;
        if (!submit(ConnectProtocol.SIGN_OUT)) return;
        cancelling = true;
        login = Login.INACTIVE;
        browser = null;
    }

    void show(int direction) {
        if (state == null) {
            actions.present(new PhonePage(parent, R.string.machines, context.getText(R.string.loading),
                    null, actions::privacy), null, 0);
            return;
        }
        if (working) {
            actions.present(new PhonePage(parent, R.string.machines, context.getText(R.string.busy),
                    null, null), null, 0);
            return;
        }
        switch (state.phase()) {
            case SIGNED_OUT -> welcome();
            case SIGNING_IN -> signingIn(direction);
            case PENDING -> pending(direction);
            case ONLINE, OFFLINE -> {
                if (signOut) leaving(direction);
                else if (review != null) review(direction);
                else directory(direction);
            }
        }
    }

    private PhonePage page(int title, CharSequence note, Runnable back) {
        PhonePage page = new PhonePage(parent, title, note, back, actions::privacy);
        current = page;
        if (state.error() && state.phase() != Phase.SIGNED_OUT) {
            page.detail(context.getText(R.string.request_failed), R.string.command_error);
        }
        return page;
    }

    private void welcome() {
        int message = !state.error() ? R.string.welcome : switch (state.loginIssue()) {
            case START -> R.string.login_start;
            case EXPIRED -> R.string.login_expired;
            case CLAIM_NETWORK -> R.string.login_claim_network;
            case CLAIM_REFUSED -> R.string.login_claim_refused;
            case CLAIM_FORMAT -> R.string.login_claim_format;
            case DIRECTORY_NETWORK -> R.string.login_directory_network;
            case DIRECTORY_REFUSED -> R.string.login_directory_refused;
            case DIRECTORY_INVALID -> R.string.login_directory_invalid;
            case STORAGE -> R.string.login_storage;
            case LIMITED -> R.string.login_limited;
            case UNKNOWN -> R.string.command_error;
        };
        int title = !state.error() ? R.string.machines
                : state.loginIssue() == LoginIssue.UNKNOWN ? R.string.signed_out : R.string.login_failed;
        PhonePage page = page(title, context.getText(message), null);
        page.welcome(() -> signIn(page, true), () -> signIn(page, false));
        actions.present(page, null, 0);
    }

    private void signIn(PhonePage page, boolean google) {
        if (current == page && state.phase() == Phase.SIGNED_OUT && submit(ConnectProtocol.signIn(google))) {
            login = Login.PREPARING;
        }
    }

    private void signingIn(int direction) {
        PhonePage page = page(R.string.browser_title, context.getText(login.hint), null);
        String code = state.code();
        if (login != Login.INACTIVE) {
            int detail = code == null ? R.string.waiting_code : login.detail;
            page.detail(context.getText(R.string.browser_code), detail, code, R.string.browser_code);
        }
        // Never start an activity from a background event. Both events and a tap
        // on the page displaying this exact code are required, in either event order.
        if (login == Login.PREPARING) {
            page.action(R.string.open_browser, true, browser == null || code == null ? null : () -> {
                if (current == page && login == Login.PREPARING && code.equals(state.code())
                        && browser != null && actions.browse(browser)) {
                    browser = null;
                    login = Login.LAUNCHED;
                    show(0);
                }
            });
        } else if (login == Login.LAUNCHED) {
            page.action(R.string.check_login, true, () -> {
                if (current == page && login == Login.LAUNCHED) checkLogin();
            });
        }
        Runnable cancel = () -> cancelLogin(page);
        page.action(R.string.cancel_login, false, cancel);
        actions.present(page, cancel, direction);
    }

    private void pending(int direction) {
        PhonePage page = page(R.string.pending_title, context.getText(R.string.pending_hint), null);
        String code = state.code();
        int detail = state.confirmed() ? R.string.waiting_detail : R.string.pending_detail;
        page.detail(context.getText(state.confirmed() ? R.string.waiting : R.string.pending_code),
                code == null ? R.string.waiting_code : detail, code, R.string.pending_code);
        if (state.canConfirm(code)) page.action(R.string.confirm_phone, true, () -> {
            if (current == page && state.canConfirm(code)) submit(ConnectProtocol.confirm(code));
        });
        page.action(R.string.refresh, false, () -> {
            if (current == page && canRefresh()) actions.send(ConnectProtocol.REFRESH);
        });
        page.action(R.string.cancel_login, false, () -> cancelLogin(page));
        actions.present(page, null, direction);
    }

    private void directory(int direction) {
        boolean connected = state.phase() == Phase.ONLINE;
        Runnable back = account ? this::machines : null;
        CharSequence note = account && state.account() != null ? state.account()
                : context.getText(account ? R.string.account_hint : R.string.choose_hint);
        if (!account && (!connected || state.devices().stream().noneMatch(Device::shared))) note = null;
        PhonePage page = page(account ? R.string.account : R.string.machines, note, back);
        if (!connected) page.detail(context.getText(R.string.connect), R.string.offline_directory);
        boolean requests = false;
        boolean shared = false;
        for (Device device : state.devices()) {
            requests |= connected && device.pending() && !device.local();
            shared |= device.shared();
            if (account) {
                page.machine(device, connected, device.local() || !connected ? null : () -> {
                    Review selected = new Review(state.account(), device);
                    if (selected.valid(state)) {
                        review = selected;
                        show(1);
                    }
                });
            } else if (device.shared()) {
                page.machine(device, connected, !state.canOpen(device) ? null : () -> actions.open(device));
            }
        }
        if (account) {
            danger(page, R.string.sign_out, () -> {
                signOut = true;
                show(1);
            });
        } else {
            if (!shared && connected) page.detail(context.getText(R.string.empty), R.string.empty_detail);
            page.action(requests ? R.string.account_requests : R.string.account, requests, this::devices);
        }
        page.action(R.string.refresh, false, () -> actions.send(ConnectProtocol.REFRESH));
        actions.present(page, back, direction);
    }

    private void backToAccount() {
        signOut = false;
        review = null;
        show(-1);
    }

    private void review(int direction) {
        Review selected = review;
        Device device = selected.device();
        PhonePage page = page(R.string.review, state.account(), this::backToAccount);
        page.detail(device.name(), device.pending() ? R.string.approve_hint : R.string.revoke_hint,
                device.code(), device.pending() ? R.string.pending_code : R.string.device_code);
        if (device.pending()) page.action(R.string.approve, true, () -> manage(selected, true));
        danger(page, device.pending() ? R.string.deny : R.string.revoke, () -> manage(selected, false));
        page.action(R.string.cancel, false, this::backToAccount);
        actions.present(page, this::backToAccount, direction);
    }

    private void manage(Review selected, boolean approve) {
        if (selected != review || !selected.permits(state, approve)) return;
        review = null;
        submit(ConnectProtocol.manage(selected.device(), approve));
    }

    private void leaving(int direction) {
        PhonePage page = page(R.string.leave_title, context.getText(R.string.leave_hint), this::backToAccount);
        danger(page, R.string.sign_out, () -> {
            if (signOut) submit(ConnectProtocol.SIGN_OUT);
        });
        page.action(R.string.cancel, false, this::backToAccount);
        actions.present(page, this::backToAccount, direction);
    }

    private void danger(PhonePage page, int label, Runnable action) {
        Button button = page.action(label, false, action);
        button.setTextColor(context.getColor(R.color.danger));
    }
}
