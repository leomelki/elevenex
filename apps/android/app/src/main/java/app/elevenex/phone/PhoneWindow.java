package app.elevenex.phone;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.graphics.Insets;
import android.os.Build;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.animation.PathInterpolator;

/** The opaque privacy layer always sits above both the native page and the web surface. */
final class PhoneWindow {
    final ViewGroup nativePage;
    final ViewGroup browser;
    final ViewGroup shield;
    private PhonePage current;
    private final ViewGroup workspace;
    private final View content;
    private final Window window;
    private final View offline;

    PhoneWindow(Activity activity, Runnable machines) {
        window = activity.getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (Build.VERSION.SDK_INT >= 33) activity.setRecentsScreenshotEnabled(false);
        // Edge-to-edge is already enforced for this target on Android 15 and later.
        if (Build.VERSION.SDK_INT < 35) window.setDecorFitsSystemWindows(false);
        activity.setContentView(R.layout.activity);
        ViewGroup root = activity.findViewById(android.R.id.content);
        root.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        root.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
        // Keep comparison codes, account details and WebView history out of saved instance state.
        root.setSaveFromParentEnabled(false);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsets.CONSUMED;
        });
        content = root.findViewById(R.id.content);
        content.setSaveFromParentEnabled(false);
        nativePage = root.findViewById(R.id.native_page);
        browser = root.findViewById(R.id.browser);
        workspace = root.findViewById(R.id.workspace);
        shield = root.findViewById(R.id.shield);
        shield.setSaveFromParentEnabled(false);
        offline = root.findViewById(R.id.offline);
        offline.setOnClickListener(v -> machines.run());
    }

    void offline(boolean show) {
        offline.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    void conceal() {
        content.setVisibility(View.INVISIBLE);
        shield.setVisibility(View.VISIBLE);
    }

    void reveal() {
        shield.setVisibility(View.GONE);
        content.setVisibility(View.VISIBLE);
    }

    void show(PhonePage page, int direction) {
        if (window.getInsetsController() != null) {
            window.getInsetsController().hide(WindowInsets.Type.ime());
        }
        workspace.animate().cancel();
        workspace.setScaleX(1);
        workspace.setScaleY(1);
        workspace.setAlpha(1);
        workspace.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        workspace.clearFocus();
        workspace.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        nativePage.setVisibility(View.VISIBLE);
        current = page;
        page.show(nativePage, direction);
    }

    PhonePage currentPage() {
        return current;
    }

    void showWorkspace(boolean entering) {
        current = null;
        nativePage.removeAllViews();
        nativePage.setVisibility(View.GONE);
        workspace.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
        workspace.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        if (entering && content.isShown() && ValueAnimator.areAnimatorsEnabled()) {
            workspace.setScaleX(0.975f);
            workspace.setScaleY(0.975f);
            workspace.setAlpha(0.72f);
            workspace.animate().scaleX(1).scaleY(1).alpha(1).setDuration(280)
                    .setInterpolator(new PathInterpolator(0.32f, 0.72f, 0f, 1f)).start();
        }
    }
}
