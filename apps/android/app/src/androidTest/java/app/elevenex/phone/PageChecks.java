package app.elevenex.phone;

import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.List;

import static app.elevenex.phone.ConnectState.*;

/** Isolated native pages only. Button intents end here, never at Connect or Android's browser. */
final class PageChecks implements ConnectPages.HostActions {
    private static final String BROWSER_CODE = "4CE2-178B-6540-AEF2";
    private static final String APPROVAL_CODE = "9B73-42CD-805E-F61A";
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
        ConnectState signedOut = new ConnectState(Phase.SIGNED_OUT, null, false, null, false, List.of());
        pages.update(signedOut, true);
        layoutNarrow();
        View google = root.findViewWithTag(R.string.google);
        TextView github = root.findViewWithTag(R.string.github);
        check("Sign in with Google".contentEquals(google.getContentDescription())
                && "Sign in with GitHub".contentEquals(github.getText()), "Provider labels");
        int target = Math.round(48 * root.getResources().getDisplayMetrics().density);
        for (View choice : List.of(google, github)) {
            check(choice.isFocusable() && choice.getHeight() >= target && choice.getWidth() >= target,
                    "Focusable provider target");
        }
        check(google.getBottom() < github.getTop(), "Google first, separate targets");
        check(google.getWidth() == github.getWidth() && google.getHeight() == github.getHeight(),
                "Equal provider sizes at 320dp");
        tap(R.string.google);
        check(sent.contains("google") && !google.isEnabled() && !github.isEnabled(), "Busy provider choices");
        pages.update(signedOut, true);
        tap(R.string.github);
        check(sent.contains("github") && browsers == 0, "Sign in intent");
        pages.browser("https://connect.elevenex.app/auth/start/abcdefghij1234567890abcdefghij1234567890-_a", true);
        pages.update(new ConnectState(Phase.SIGNING_IN, null, false, null, false, List.of()), true);
        check(!root.findViewWithTag(R.string.open_browser).isEnabled(), "Wait for the browser code");
        pages.update(new ConnectState(Phase.SIGNING_IN, null, false, BROWSER_CODE, false, List.of()), true);
        checkCode("Browser code", BROWSER_CODE);
        check(browsers == 0, "See browser code before leaving");
        tap(R.string.open_browser);
        check(browsers == 1 && root.findViewWithTag(R.string.open_browser) == null, "One browser handoff");
        pages.update(new ConnectState(Phase.PENDING, "account", false, null, false, List.of()), true);
        check(root.findViewWithTag(R.string.confirm_phone) == null, "Wait for the device approval code");
        pages.update(new ConnectState(Phase.PENDING, "account", false, APPROVAL_CODE, false, List.of()), true);
        checkCode("Device approval code", APPROVAL_CODE);
        check(!sent.contains("confirm"), "No automatic confirmation");
        tap(R.string.confirm_phone);
        check(sent.contains("confirm") && sent.contains(APPROVAL_CODE), "Confirm second code");
        pages.update(new ConnectState(Phase.PENDING, "account", true, APPROVAL_CODE, false, List.of()), true);
        check(root.findViewWithTag(R.string.confirm_phone) == null, "Already confirmed");

        Device pending = new Device("ask", "Laptop", APPROVAL_CODE, null, false, true, false);
        Device privateDevice = new Device("private", "Private", OTHER, null, false, false, false);
        Device server = new Device("server", "Build", "0123-4567-89AB-CDEF", Host.SERVER, false, false, true);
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
        checkCode("Device approval code", APPROVAL_CODE);
        check(sent == null, "Only review on first tap");
        View stale = root.findViewWithTag(R.string.approve);
        pages.update(new ConnectState(Phase.ONLINE, "account", true, null, false, List.of(server)), true);
        stale.performClick();
        check(sent == null, "No approval after removal");
        pages.update(online, true);
        tap("ask");
        tap(R.string.approve);
        check(sent.contains("approve") && sent.contains(APPROVAL_CODE) && sent.contains("ask"), "Explicit approval");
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

    private void layoutNarrow() {
        float density = root.getResources().getDisplayMetrics().density;
        int width = Math.round(320 * density);
        int height = Math.round(568 * density);
        // This detached tree has no ViewRoot to schedule layout requests during layout.
        for (int pass = 0; pass < 2; pass++) {
            forceLayout(root);
            root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
            root.layout(0, 0, width, height);
        }
    }

    private static void forceLayout(View view) {
        view.forceLayout();
        if (view instanceof ViewGroup group) {
            for (int i = 0; i < group.getChildCount(); i++) forceLayout(group.getChildAt(i));
        }
    }

    private void checkCode(String label, String expected) {
        layoutNarrow();
        TextView code = root.findViewById(R.id.code);
        String spoken = code.getContentDescription().toString();
        check(spoken.startsWith(label) && spoken.replace(" ", "").endsWith(expected), "Spoken " + label);
        String visible = code.getText().toString();
        check(visible.replace('\n', '-').equals(expected), "Complete " + label);
        check(code.getLineCount() == visible.split("\n").length, "Whole groups only");
        for (int i = 0; i < code.getLineCount(); i++) {
            check(code.getLayout().getEllipsisCount(i) == 0
                    && code.getLayout().getLineWidth(i) <= code.getLayout().getWidth(), "Visible code line");
        }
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
