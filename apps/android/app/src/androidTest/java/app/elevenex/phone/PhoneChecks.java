package app.elevenex.phone;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.FutureTask;

/** Framework-only instrumentation. Run on a clean test installation. No host is contacted. */
public final class PhoneChecks extends Instrumentation {
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        Activity activity = null;
        int code = Activity.RESULT_CANCELED;
        try {
            int policies = new PolicyChecks().run();
            Context context = getTargetContext();
            check(context.getSharedPreferences("phone", Context.MODE_PRIVATE).getAll().isEmpty(),
                    "Use a fresh test installation");
            checkStore(context.getSharedPreferences("instrumentation", Context.MODE_PRIVATE));
            checkPicker();
            Intent launch = new Intent(context, MainActivity.class)
                    .setAction(Intent.ACTION_MAIN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .setData(Uri.parse("https://untrusted.invalid/phone/machines"));
            Activity phone = startActivitySync(launch);
            activity = phone;
            waitForIdleSync();
            onUi(() -> {
                checkOnboarding(phone);
                checkWebView(phone);
            });
            code = Activity.RESULT_OK;
            report.putString(REPORT_KEY_STREAMRESULT, "Passed " + policies
                    + " origin checks and native onboarding, privacy, storage, picker and WebView checks\n");
        } catch (Throwable failure) {
            report.putString(REPORT_KEY_STREAMRESULT, android.util.Log.getStackTraceString(failure));
        } finally {
            if (activity != null) runOnMainSync(activity::finish);
            finish(code, report);
        }
    }

    private void onUi(Runnable assertions) throws Exception {
        FutureTask<Void> task = new FutureTask<>(assertions, null);
        runOnMainSync(task);
        task.get();
    }

    static void checkStore(SharedPreferences test) {
        test.edit().clear().putStringSet("machines", Set.of("http://x", "https://x/key")).apply();
        try {
            MachineStore store = new MachineStore(test);
            check(store.machines().isEmpty(), "Revalidate stored origins");
            MachineOrigin one = MachineOrigin.fromAddress("https://one.invalid/");
            MachineOrigin two = MachineOrigin.fromAddress("https://two.invalid:9443/");
            store.select(one);
            check(store.returningMachine() == null, "Do not reopen an uncommitted load");
            store.setReturnToWorkspace(true);
            check(one.equals(new MachineStore(test).returningMachine()), "Committed return");
            try {
                store.select(two);
                throw new AssertionError("Switched origin without clearing sign-in");
            } catch (IllegalStateException expected) {
                check(one.equals(store.owner()), "Keep owner until the switch is confirmed");
            }
            store.disconnect(one, false);
            store = new MachineStore(test);
            check(store.needsClear() && store.returningMachine() == null, "Interrupted site switch");
            try {
                store.select(two);
                throw new AssertionError("Reused WebView cookies across origins");
            } catch (IllegalStateException expected) {
                check(store.owner() == null, "No new owner until cookie removal");
            }
            store.cleared();
            store.select(two);
            store.select(MachineOrigin.fromAddress("https://TWO.invalid:9443"));
            check(store.machines().size() == 2 && store.machines().get(0).equals(two), "Deduplicate");
            store.disconnect(one, true);
            check(store.machines().size() == 1 && two.equals(store.owner()), "Keep the active owner");
            store.setReturnToWorkspace(true);
            store.disconnect(two, true);
            check(store.machines().isEmpty() && store.returningMachine() == null
                    && store.owner() == null && store.needsClear(), "Forget the last machine");
            store.setLock(true);
            check(new MachineStore(test).lockEnabled(), "App lock survives a restart");
        } finally {
            test.edit().clear().apply();
        }
    }

    static void checkPicker() {
        Intent single = AttachmentPicker.documentRequest(new String[]{"image/*"}, false);
        check(Intent.ACTION_OPEN_DOCUMENT.equals(single.getAction())
                && single.hasCategory(Intent.CATEGORY_OPENABLE)
                && "image/*".equals(single.getType()), "Use the document picker");
        check(single.getFlags() == Intent.FLAG_GRANT_READ_URI_PERMISSION, "Only temporary reads");
        Intent multi = AttachmentPicker.documentRequest(
                new String[]{"image/png, application/pdf", "file://secret", "image/png"}, true);
        check(multi.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false)
                && "*/*".equals(multi.getType())
                && multi.getStringArrayExtra(Intent.EXTRA_MIME_TYPES).length == 2,
                "Bound, deduplicate and sanitize MIME types");
    }

    private void checkOnboarding(Activity activity) {
        check((activity.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0,
                "Secure window");
        check(activity.<FrameLayout>findViewById(R.id.browser).getChildCount() == 0,
                "No browser or navigation from intent data");
        EditText field = activity.findViewById(R.id.address);
        View connect = activity.findViewById(R.id.connect);
        check(field.length() == 0 && !connect.isEnabled(), "Native first run");
        field.setText("https://user:pass@studio.invalid/");
        connect.performClick();
        check(activity.findViewById(R.id.validation).getVisibility() == View.VISIBLE,
                "Reject credentials without leaving the form");
        check(activity.<FrameLayout>findViewById(R.id.browser).getChildCount() == 0, "Stay offline");
        field.setText("https://studio");
        activity.findViewById(R.id.privacy).performClick();
        check(activity.findViewById(R.id.app_lock) != null && activity.findViewById(R.id.clear_data) != null,
                "Native privacy controls");
        callActivityOnPause(activity);
        check(activity.findViewById(R.id.content).getVisibility() == View.INVISIBLE
                && activity.findViewById(R.id.shield).getVisibility() == View.VISIBLE, "Pause shield");
        callActivityOnResume(activity);
        activity.findViewById(R.id.back).performClick();
        TextView heading = activity.findViewById(R.id.heading);
        check(heading.getText().toString().equals(activity.getString(R.string.connect_title)),
                "Return to onboarding");
        check(activity.<EditText>findViewById(R.id.address).getText().toString().equals("https://studio"),
                "Returning from Privacy preserves the unfinished address");
    }

    private static void checkWebView(Activity activity) {
        FrameLayout parent = new FrameLayout(activity);
        MachineOrigin origin = MachineOrigin.fromAddress("https://studio.invalid");
        Workspace workspace = new Workspace(parent, origin, new AttachmentPicker(activity),
                (MainActivity) activity);
        try {
            WebView web = (WebView) parent.getChildAt(0);
            WebSettings settings = web.getSettings();
            check(settings.getJavaScriptEnabled() && settings.getDomStorageEnabled(), "Workspace support");
            check(settings.getUserAgentString().endsWith(" ElevenexPhone/1")
                    && settings.getUserAgentString().contains("Mozilla/"), "Append discovery token");
            check(!settings.getAllowContentAccess() && !settings.getAllowFileAccess(), "No local URLs");
            check(settings.getMixedContentMode() == WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    && settings.getSafeBrowsingEnabled(), "Secure transport");
            check(!settings.getJavaScriptCanOpenWindowsAutomatically()
                    && !CookieManager.getInstance().acceptThirdPartyCookies(web), "No implicit grants");
            check(workspace.shouldInterceptRequest(web, resource("https://studio.invalid/api")) == null,
                    "Same-origin requests reach the WebView");
            check(workspace.shouldInterceptRequest(web, resource("https://studio.invalid:9443/api"))
                    .getStatusCode() == 403, "Port change blocked");
            check(workspace.shouldInterceptRequest(web, resource("file:///data/local/secret"))
                    .getStatusCode() == 403, "Local resource blocked");
            boolean[] denied = {false};
            web.getWebChromeClient().onPermissionRequest(new PermissionRequest() {
                @Override public Uri getOrigin() { return Uri.parse(origin.root()); }
                @Override public String[] getResources() { return new String[]{RESOURCE_AUDIO_CAPTURE}; }
                @Override public void grant(String[] permissions) { throw new AssertionError("Silent grant"); }
                @Override public void deny() { denied[0] = true; }
            });
            check(denied[0], "Media permission denied even to a trusted machine");
            check(!workspace.back(), "No fake history before the first page");
        } finally {
            workspace.close();
        }
        check(parent.getChildCount() == 0, "Detach the renderer on close");
    }

    private static WebResourceRequest resource(String url) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return false; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return "GET"; }
            @Override public Map<String, String> getRequestHeaders() { return Map.of(); }
        };
    }

    private static void check(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
    }
}
