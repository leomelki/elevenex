package app.elevenex.phone;

import android.animation.ValueAnimator;
import android.content.Context;
import android.util.TypedValue;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.PathInterpolator;
import android.widget.Button;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.Space;
import android.widget.Switch;
import android.widget.TextView;

/** Native pages share a header, scroll area and short forward/back transitions. */
final class PhonePage {
    private final Context context;
    private final LayoutInflater inflater;
    private final LinearLayout body;
    private final View page;
    private final boolean largeText;
    private LinearLayout machines;

    PhonePage(ViewGroup parent, int title, CharSequence note, Runnable back, Runnable privacy) {
        context = parent.getContext();
        largeText = context.getResources().getConfiguration().fontScale >= 1.3f;
        inflater = LayoutInflater.from(context);
        page = inflater.inflate(R.layout.page, parent, false);
        body = page.findViewById(R.id.body);
        TextView heading = page.findViewById(R.id.heading);
        heading.setText(title);
        page.setAccessibilityPaneTitle(heading.getText());
        TextView explanation = page.findViewById(R.id.explanation);
        if (note == null) explanation.setVisibility(View.GONE);
        else explanation.setText(note);
        if (back != null) {
            page.findViewById(R.id.brand).setVisibility(View.GONE);
            View button = page.findViewById(R.id.back);
            button.setVisibility(View.VISIBLE);
            button.setOnClickListener(v -> back.run());
        }
        View settings = page.findViewById(R.id.privacy);
        if (privacy == null) settings.setVisibility(View.GONE);
        else settings.setOnClickListener(v -> privacy.run());

        int maxWidth = Math.round(520 * context.getResources().getDisplayMetrics().density);
        int width = parent.getWidth() > 0 ? parent.getWidth()
                : context.getResources().getDisplayMetrics().widthPixels;
        int initialSide = Math.max(0, (width - maxWidth) / 2);
        page.setPadding(initialSide, 0, initialSide, 0);
        page.addOnLayoutChangeListener((v, left, top, right, bottom, l, t, r, b) -> {
            int side = Math.max(0, (right - left - maxWidth) / 2);
            if (v.getPaddingLeft() != side) v.setPadding(side, 0, side, 0);
        });
    }

    void welcome(Runnable googleSignIn, Runnable githubSignIn) {
        View card = inflater.inflate(R.layout.connect, body, false);
        ImageButton google = card.findViewById(R.id.google);
        Button github = card.findViewById(R.id.github);
        // Scale both choices with text size, within the space available for the
        // complete 720 × 160 Google button. Keep the hit area even in split screen.
        float density = context.getResources().getDisplayMetrics().density;
        int preferred = Math.round(Math.max(216 * density, Math.min(324 * density, github.getTextSize() * 14)));
        card.addOnLayoutChangeListener((v, left, top, right, bottom, l, t, r, b) -> {
            if (right - left == r - l) return;
            int width = Math.min(preferred, right - left - v.getPaddingLeft() - v.getPaddingRight());
            int height = Math.max(Math.round(48 * density), Math.round(width / 4.5f));
            ViewGroup.LayoutParams bounds = google.getLayoutParams();
            bounds.width = width;
            bounds.height = height;
            google.setLayoutParams(bounds);
            github.setWidth(width);
            github.setMinHeight(height);
            github.setTextSize(TypedValue.COMPLEX_UNIT_PX, Math.max(15 * density, width / 14f));
        });
        google.setTag(R.string.google);
        github.setTag(R.string.github);
        google.setOnClickListener(v -> googleSignIn.run());
        github.setOnClickListener(v -> githubSignIn.run());
        body.addView(card);
    }

    void detail(CharSequence name, int description) {
        detail(name, description, null, 0);
    }

    void detail(CharSequence name, int description, String code, int codeLabel) {
        View card = inflater.inflate(R.layout.detail, body, false);
        ((TextView) card.findViewById(R.id.label)).setText(name);
        ((TextView) card.findViewById(R.id.detail)).setText(description);
        TextView value = card.findViewById(R.id.code);
        if (code == null) value.setVisibility(View.GONE);
        else {
            value.setText(code);
            value.setContentDescription(context.getString(codeLabel) + ", " + code.replace("", " ").trim());
            // Never strand a character on its own when a narrow display or
            // large font needs multiple lines for the comparison.
            value.addOnLayoutChangeListener((v, left, top, right, bottom, l, t, r, b) -> {
                if (right - left == r - l) return;
                int width = right - left - v.getPaddingLeft() - v.getPaddingRight();
                String lines = code;
                if (value.getPaint().measureText(code) > width) {
                    lines = value.getPaint().measureText(code, 0, 9) > width
                            ? code.replace("-", "\n") : code.substring(0, 9) + "\n" + code.substring(10);
                }
                if (!lines.contentEquals(value.getText())) value.setText(lines);
            });
        }
        body.addView(card);
    }

    void machine(ConnectState.Device device, boolean connected, Runnable click) {
        if (machines == null) {
            machines = (LinearLayout) inflater.inflate(R.layout.machines, body, false);
            body.addView(machines);
        }
        View row = inflater.inflate(R.layout.machine, machines, false);
        ImageView icon = row.findViewById(R.id.machine_icon);
        if (largeText) {
            icon.setVisibility(View.GONE);
            View text = row.findViewById(R.id.machine_text);
            ((ViewGroup.MarginLayoutParams) text.getLayoutParams()).setMarginStart(0);
        }
        if (device.host() == ConnectState.Host.SERVER) icon.setImageResource(R.drawable.ic_server);
        if (device.host() == null) icon.setImageResource(device.local() ? R.drawable.ic_phone : R.drawable.ic_shield);
        ((TextView) row.findViewById(R.id.host)).setText(device.name());
        TextView status = row.findViewById(R.id.status);
        if (device.local()) status.setText(R.string.local_device);
        else if (device.pending()) status.setText(R.string.request);
        else if (!device.shared()) status.setText(R.string.access_only);
        else {
            boolean online = connected && device.online();
            int type = device.host() == ConnectState.Host.SERVER ? R.string.server : R.string.desktop;
            status.setText(context.getString(online ? R.string.online : R.string.offline, context.getString(type)));
            if (online) status.setTextColor(context.getColor(R.color.accent));
        }
        row.setScreenReaderFocusable(true);
        row.setTag(device.id());
        if (click == null) {
            row.findViewById(R.id.chevron).setVisibility(View.GONE);
            row.setEnabled(false);
        } else {
            row.setFocusable(true);
            row.setOnClickListener(v -> click.run());
        }
        machines.addView(row);
    }

    Button save(ExportEvent.Offer offer, Runnable approve, Runnable cancel) {
        View card = inflater.inflate(R.layout.save, body, false);
        TextView source = card.findViewById(R.id.save_source);
        int type;
        if (offer.source() instanceof ExportEvent.Report report) {
            source.setText(context.getString(R.string.save_report, report.id(), report.revision()));
            type = R.string.save_text;
        } else {
            String site = ((ExportEvent.Download) offer.source()).origin();
            source.setText(site == null ? context.getString(R.string.save_unknown_site)
                    : context.getString(R.string.save_site, site));
            type = R.string.save_binary;
        }
        ((TextView) card.findViewById(R.id.save_label)).setText(offer.label());
        ((TextView) card.findViewById(R.id.save_name)).setText(offer.basename());
        ((TextView) card.findViewById(R.id.save_size)).setText(
                context.getResources().getQuantityString(R.plurals.save_details, offer.total(),
                        context.getString(type), offer.total()));
        body.addView(card);
        // Keep both actions in thumb reach. With large type the gap collapses and the page scrolls.
        ((LinearLayout.LayoutParams) body.getLayoutParams()).weight = 1;
        body.addView(new Space(context), new LinearLayout.LayoutParams(0, 0, 1));
        Button choose = action(R.string.save_choose, true, approve);
        choose.setFilterTouchesWhenObscured(true);
        choose.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        action(R.string.cancel, false, cancel);
        return choose;
    }

    void connection(String name, boolean loading) {
        inflater.inflate(R.layout.connection, body);
        ((TextView) body.findViewById(R.id.host)).setText(name);
        if (largeText) body.findViewById(R.id.machine_icon).setVisibility(View.GONE);
        if (!loading || !ValueAnimator.areAnimatorsEnabled()) {
            body.findViewById(R.id.progress).setVisibility(View.GONE);
        }
    }

    void privacy(boolean enabled, boolean supported, Runnable change, Runnable erase) {
        inflater.inflate(R.layout.privacy, body);
        Switch toggle = body.findViewById(R.id.app_lock);
        toggle.setChecked(enabled);
        toggle.setEnabled(supported);
        toggle.setOnCheckedChangeListener((button, checked) -> {
            // Taps, drags and keyboard changes all need the same verification.
            if (checked == enabled) return;
            toggle.setChecked(enabled);
            change.run();
        });
        if (!supported) {
            TextView detail = body.findViewById(R.id.lock_help);
            detail.setText(R.string.lock_unavailable);
        }
        body.findViewById(R.id.clear_data).setOnClickListener(v -> erase.run());
    }

    Button action(int label, boolean primary, Runnable click) {
        Button button = (Button) inflater.inflate(primary ? R.layout.primary : R.layout.action, body, false);
        button.setText(label);
        button.setTag(label);
        if (click == null) button.setEnabled(false);
        else button.setOnClickListener(v -> click.run());
        body.addView(button);
        return button;
    }

    void waiting() {
        for (int id : new int[]{R.id.google, R.id.github}) {
            View provider = body.findViewById(id);
            if (provider != null) {
                provider.setEnabled(false);
                provider.setAlpha(0.55f);
            }
        }
        for (int i = 0; i < body.getChildCount(); i++) {
            if (body.getChildAt(i) instanceof Button button) {
                button.setEnabled(false);
                button.setTextColor(context.getColor(R.color.muted));
            }
        }
        page.findViewById(R.id.back).setEnabled(false);
        page.findViewById(R.id.privacy).setEnabled(false);
        TextView message = page.findViewById(R.id.explanation);
        message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        message.setText(R.string.busy);
        message.setVisibility(View.VISIBLE);
    }

    void show(ViewGroup parent, int direction) {
        View previous = parent.getChildAt(0);
        if (previous != null) previous.animate().cancel();
        boolean updating = direction == 0 && previous != null
                && page.getAccessibilityPaneTitle().equals(previous.getAccessibilityPaneTitle());
        View focused = updating ? previous.findFocus() : null;
        parent.removeAllViews();
        page.setAlpha(1f);
        page.setTranslationX(0);
        parent.addView(page);
        if (updating) {
            int scroll = previous.getScrollY();
            page.post(() -> {
                if (page.getParent() == parent) page.scrollTo(0, scroll);
            });
            if (focused != null && focused.getTag() != null) {
                View replacement = page.findViewWithTag(focused.getTag());
                if (replacement != null) replacement.requestFocus();
            }
        }
        if (direction == 0 || !ValueAnimator.areAnimatorsEnabled()) return;
        float width = Math.min(parent.getWidth(), 520 * context.getResources().getDisplayMetrics().density);
        float offset = direction > 0 ? 0.15f : -0.10f;
        page.setTranslationX((parent.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1 : 1)
                * width * offset);
        page.setAlpha(0.65f);
        page.animate().translationX(0).alpha(1).setDuration(direction > 0 ? 280 : 200)
                .setInterpolator(new PathInterpolator(0.16f, 1, 0.3f, 1)).start();
    }
}
