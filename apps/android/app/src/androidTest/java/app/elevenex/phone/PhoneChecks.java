package app.elevenex.phone;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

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
            check(!new java.io.File(context.getNoBackupFilesDir(), "connect.vault").exists()
                    && !new java.io.File(context.getNoBackupFilesDir(), "mobile").exists(), "Use fresh app data");
            DeviceChecks.run(context);
            checkWriter(context);
            checkPicker();
            Intent launch = new Intent(context, MainActivity.class)
                    .setAction(Intent.ACTION_MAIN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .setData(Uri.parse("https://untrusted.invalid/phone/machines"));
            Activity phone = startActivitySync(launch);
            activity = phone;
            waitForIdleSync();
            awaitOnboarding(phone);
            onUi(() -> {
                checkOnboarding(phone);
                checkSave(phone);
                new PageChecks(new FrameLayout(phone)).run();
                checkWebView(phone);
            });
            new WorkspaceChecks(this, (MainActivity) phone).run();
            code = Activity.RESULT_OK;
            report.putString(REPORT_KEY_STREAMRESULT, "Passed " + policies
                    + " Connect checks, native pages, picker, Android Keystore and Angular WebView round trip\n");
        } catch (Throwable failure) {
            // Framework and parser exceptions can include private inputs.
            while (failure.getCause() != null) failure = failure.getCause();
            String reason = failure instanceof AssertionError ? failure.getMessage() : failure.getClass().getSimpleName();
            StringBuilder result = new StringBuilder("Failed: ").append(reason).append('\n');
            for (StackTraceElement frame : failure.getStackTrace()) {
                if (frame.getClassName().startsWith("app.elevenex.phone.")) result.append(frame).append('\n');
            }
            report.putString(REPORT_KEY_STREAMRESULT, result.toString());
        } finally {
            if (activity != null) runOnMainSync(activity::finish);
            finish(code, report);
        }
    }

    private void awaitOnboarding(Activity phone) throws Exception {
        CompletableFuture<Void> ready = new CompletableFuture<>();
        onUi(new Runnable() {
            @Override public void run() {
                View page = phone.findViewById(R.id.native_page);
                if (page.findViewWithTag(R.string.google) != null) ready.complete(null);
                else if (!ready.isDone()) page.postOnAnimation(this);
            }
        });
        try {
            ready.get(10, TimeUnit.SECONDS);
        } catch (TimeoutException expired) {
            throw new AssertionError("Signed-out startup timed out. Check the mobile library and initial state");
        } finally {
            ready.cancel(false);
        }
    }

    void onUi(Runnable assertions) throws Exception {
        FutureTask<Void> task = new FutureTask<>(assertions, null);
        runOnMainSync(task);
        task.get();
    }

    private static void checkWriter(Context context) throws IOException {
        Path path = Files.createTempFile(context.getCacheDir().toPath(), "save-", ".bin");
        byte[] binary = {0, 13, 10, -1};
        SaveDocument document = new SaveDocument(signal -> ParcelFileDescriptor.open(path.toFile(),
                ParcelFileDescriptor.MODE_WRITE_ONLY | ParcelFileDescriptor.MODE_TRUNCATE), binary.length);
        try {
            document.open();
            document.write(binary, 0, 2);
            document.write(binary, 2, 2);
            check(document.complete() && Arrays.equals(Files.readAllBytes(path), binary), "Exact file bytes");
        } finally {
            document.abort();
            Files.deleteIfExists(path);
        }
        ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createReliablePipe();
        try (ParcelFileDescriptor read = pipe[0]; ParcelFileDescriptor write = pipe[1]) {
            SaveDocument interrupted = new SaveDocument(signal -> write, 1);
            interrupted.open();
            interrupted.abort();
            check(!write.getFileDescriptor().valid(), "Release interrupted descriptor");
            try {
                read.checkError();
                throw new AssertionError("Interrupted pipe closed as successful");
            } catch (IOException expected) {
                // closeWithError lets a cooperating provider discard its incomplete data.
            }
        }
    }

    private static void checkSave(Activity activity) {
        ExportEvent.Offer offer = new ExportEvent.Offer("a".repeat(64), "box", 80,
                "12345678-9abc-4def-b012-3456789abcde", new ExportEvent.Download(4, "https://example.test"),
                "../misleading.html", "download-4.bin", "application/octet-stream", 7);
        Intent request = SaveDocument.request(offer);
        check(Intent.ACTION_CREATE_DOCUMENT.equals(request.getAction())
                && request.hasCategory(Intent.CATEGORY_OPENABLE) && request.getData() == null
                && request.getFlags() == Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                && offer.mime().equals(request.getType())
                && offer.basename().equals(request.getStringExtra(Intent.EXTRA_TITLE)), "Scoped Files proposal");
        Intent foreign = new Intent().setData(Uri.parse("file:///private"))
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        check(SaveDocument.selected(activity, foreign, 7) == null, "Reject file paths");
        Intent multiple = new Intent().setData(Uri.parse("content://example/document/1"))
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        multiple.setClipData(android.content.ClipData.newRawUri("other", Uri.parse("content://example/document/2")));
        check(SaveDocument.selected(activity, multiple, 7) == null, "Reject ambiguous Files results");
        boolean[] acted = new boolean[2];
        FrameLayout root = new FrameLayout(activity);
        PhonePage page = new PhonePage(root, R.string.save_title,
                activity.getString(R.string.save_machine, "Build", 4), () -> acted[1] = true, null);
        View choose = page.save(offer, () -> acted[0] = true, () -> acted[1] = true);
        page.show(root, 0);
        check(root.<TextView>findViewById(R.id.save_source).getText().toString().contains("https://example.test")
                && offer.label().contentEquals(root.<TextView>findViewById(R.id.save_label).getText())
                && offer.basename().contentEquals(root.<TextView>findViewById(R.id.save_name).getText())
                && choose.isFocusable() && choose.getFilterTouchesWhenObscured(), "Separate untrusted label");
        root.findViewWithTag(R.string.cancel).performClick();
        check(!acted[0] && acted[1], "Cancel never approves");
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
        View root = activity.findViewById(R.id.native_page);
        check(root.findViewWithTag(R.string.google) != null && root.findViewWithTag(R.string.github) != null,
                "Native Connect choices");
        activity.findViewById(R.id.privacy).performClick();
        check(activity.findViewById(R.id.app_lock) != null && activity.findViewById(R.id.clear_data) != null,
                "Native privacy controls");
        callActivityOnPause(activity);
        check(activity.findViewById(R.id.content).getVisibility() == View.INVISIBLE
                && activity.findViewById(R.id.shield).getVisibility() == View.VISIBLE, "Pause shield");
        callActivityOnResume(activity);
        activity.findViewById(R.id.back).performClick();
        TextView heading = activity.findViewById(R.id.heading);
        check(heading.getText().toString().equals(activity.getString(R.string.machines)),
                "Return to Machines");
    }

    private static void checkWebView(Activity activity) {
        FrameLayout parent = new FrameLayout(activity);
        MachineOrigin origin = new MachineOrigin(51234);
        Workspace workspace = new Workspace(parent, origin, new AttachmentPicker(activity),
                (MainActivity) activity);
        try {
            WebView web = (WebView) parent.getChildAt(0);
            WebSettings settings = web.getSettings();
            check(settings.getJavaScriptEnabled() && settings.getDomStorageEnabled(), "Workspace support");
            check(settings.getUserAgentString().endsWith(" ElevenexPhone/1 ElevenexConnect/1")
                    && settings.getUserAgentString().contains("Mozilla/"), "Append discovery token");
            check(!settings.getAllowContentAccess() && !settings.getAllowFileAccess(), "No local URLs");
            check(settings.getMixedContentMode() == WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    && settings.getSafeBrowsingEnabled(), "Secure transport");
            check(!settings.getJavaScriptCanOpenWindowsAutomatically()
                    && !CookieManager.getInstance().acceptThirdPartyCookies(web), "No implicit grants");
            check(workspace.shouldInterceptRequest(web, resource("http://127.0.0.1:51234/api")) == null,
                    "Same-origin requests reach the WebView");
            check(workspace.shouldInterceptRequest(web, resource("http://127.0.0.1:51235/api"))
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

    static void check(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
    }
}
