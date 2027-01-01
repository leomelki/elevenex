package app.elevenex.phone;

import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.List;

import static app.elevenex.phone.ConnectState.*;

/** Isolated native pages only. Button intents end here, never at Connect or Android's browser. */
final class PageChecks implements ConnectPages.HostActions {
    private static final String CODE = "1234-5678-90AB-CDEF";
    private static final String OTHER = "AAAA-BBBB-CCCC-DDDD";
    private final FrameLayout root;
    private String sent;
    private int browsers;
    private Device opened;

    PageChecks(FrameLayout root) {
        this.root = root;
    }

    void run() {
        ConnectPages pages = new ConnectPages(root, this);
        pages.update(new ConnectState(Phase.SIGNED_OUT, null, false, null, false, List.of()), true);
        tap(R.string.github);
        check(sent.contains("github") && browsers == 0, "Sign in intent");
        pages.browser("https://connect.elevenex.app/auth/start/abcdefghij1234567890abcdefghij1234567890-_a", true);
        pages.update(new ConnectState(Phase.SIGNING_IN, null, false, CODE, false, List.of()), true);
        check(code().equals(CODE) && browsers == 0, "See browser code before leaving");
        tap(R.string.open_browser);
        check(browsers == 1 && root.findViewWithTag(R.string.open_browser) == null, "One browser handoff");
        pages.update(new ConnectState(Phase.PENDING, "account", false, OTHER, false, List.of()), true);
        check(code().equals(OTHER) && !sent.contains("confirm"), "No automatic confirmation");
        tap(R.string.confirm_phone);
        check(sent.contains("confirm") && sent.contains(OTHER), "Confirm second code");
        pages.update(new ConnectState(Phase.PENDING, "account", true, OTHER, false, List.of()), true);
        check(root.findViewWithTag(R.string.confirm_phone) == null, "Already confirmed");

        Device pending = new Device("ask", "Laptop", CODE, null, false, true, false);
        Device privateDevice = new Device("private", "Private", OTHER, null, false, false, false);
        Device server = new Device("server", "Build", CODE, Host.SERVER, false, false, true);
        Device offline = new Device("offline", "Desktop", OTHER, Host.DESKTOP, false, false, false);
        ConnectState online = new ConnectState(Phase.ONLINE, "account", true, null, false,
                List.of(server, pending, privateDevice, offline));
        pages.update(online, true);
        check(root.findViewWithTag("ask") == null && root.findViewWithTag("private") == null,
                "Machines hides private and pending devices");
        check(!root.findViewWithTag("offline").isClickable(), "Offline row");
        tap("server");
        check(server.equals(opened), "Open the selected shared server");
        tap(R.string.account_requests);
        sent = null;
        tap("ask");
        check(sent == null && code().equals(CODE), "Only review on first tap");
        View stale = root.findViewWithTag(R.string.approve);
        pages.update(new ConnectState(Phase.ONLINE, "account", true, null, false, List.of(server)), true);
        stale.performClick();
        check(sent == null, "No approval after removal");
        pages.update(online, true);
        tap("ask");
        tap(R.string.approve);
        check(sent.contains("approve") && sent.contains(CODE) && sent.contains("ask"), "Explicit approval");
        pages.update(online, true);
        tap("private");
        check(root.findViewWithTag(R.string.approve) == null, "Approved member");
        tap(R.string.revoke);
        check(sent.contains("revoke") && sent.contains(OTHER), "Explicit revocation");
        pages.update(online, true);
        sent = null;
        tap(R.string.sign_out);
        check(sent == null, "Review sign-out");
        tap(R.string.sign_out);
        check(ConnectProtocol.SIGN_OUT.equals(sent), "Sign out");
    }

    private String code() {
        return root.<TextView>findViewById(R.id.code).getText().toString();
    }

    private void tap(Object tag) {
        View view = root.findViewWithTag(tag);
        check(view != null && view.isEnabled() && view.performClick(), "Missing action " + tag);
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    @Override public void present(PhonePage page, Runnable back, int direction) { page.show(root, 0); }
    @Override public void privacy() { throw new AssertionError(); }
    @Override public void open(Device device) { opened = device; }
    @Override public boolean send(String command) { sent = command; return true; }
    @Override public boolean browse(String url) { browsers++; return true; }
}
