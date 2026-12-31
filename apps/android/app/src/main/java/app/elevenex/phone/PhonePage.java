package app.elevenex.phone;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Rect;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.KeyEvent;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.PathInterpolator;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Switch;
import android.widget.TextView;

import java.util.function.Consumer;

/** Native pages share the study's header, scroll area and short forward/back transitions. */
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

    void form(MachineOrigin suggested, Consumer<MachineOrigin> open) {
        inflater.inflate(R.layout.connect, body);
        EditText address = body.findViewById(R.id.address);
        View connect = body.findViewById(R.id.connect);
        View validation = body.findViewById(R.id.validation);
        if (largeText) address.setHint(R.string.short_address_hint);
        // After the keyboard resizes the window, keep the field and its action together.
        page.addOnLayoutChangeListener((v, left, top, right, bottom, l, t, r, b) -> {
            if (address.hasFocus() && bottom - top < b - t) {
                body.requestRectangleOnScreen(new Rect(0, address.getTop(), body.getWidth(),
                        connect.getBottom()), true);
            }
        });
        connect.setEnabled(false);
        address.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                validation.setVisibility(View.GONE);
                connect.setEnabled(s.length() > 0);
            }
        });
        connect.setOnClickListener(v -> {
            MachineOrigin machine = MachineOrigin.fromAddress(address.getText().toString());
            if (machine == null) {
                validation.setVisibility(View.VISIBLE);
                address.requestFocus();
                return;
            }
            open.accept(machine);
        });
        address.setOnEditorActionListener((v, action, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER
                    && event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0;
            return (action == EditorInfo.IME_ACTION_GO || enter) && connect.isEnabled()
                    && connect.performClick();
        });
        if (suggested != null) {
            address.setText(suggested.origin);
            address.setSelection(address.length());
        }
    }

    void machine(MachineOrigin machine, int label, Runnable open, Runnable remove) {
        if (machines == null) {
            machines = (LinearLayout) inflater.inflate(R.layout.machines, body, false);
            body.addView(machines);
        }
        View row = inflater.inflate(R.layout.machine, machines, false);
        if (largeText) {
            row.findViewById(R.id.machine_icon).setVisibility(View.GONE);
            View text = row.findViewById(R.id.machine_text);
            ((ViewGroup.MarginLayoutParams) text.getLayoutParams()).setMarginStart(0);
        }
        TextView host = row.findViewById(R.id.host);
        host.setText(machine.authority);
        TextView status = row.findViewById(R.id.status);
        status.setText(label);
        if (label == R.string.continue_session) status.setTextColor(context.getColor(R.color.accent));
        View select = row.findViewById(R.id.open_machine);
        select.setScreenReaderFocusable(true);
        select.setOnClickListener(v -> open.run());
        View forget = row.findViewById(R.id.remove);
        forget.setContentDescription(context.getString(R.string.remove_label, machine.authority));
        forget.setOnClickListener(v -> remove.run());
        machines.addView(row);
    }

    void connection(MachineOrigin machine, boolean loading) {
        inflater.inflate(R.layout.connection, body);
        TextView host = body.findViewById(R.id.host);
        host.setText(machine.origin);
        if (largeText) body.findViewById(R.id.machine_icon).setVisibility(View.GONE);
        if (!loading || !ValueAnimator.areAnimatorsEnabled()) {
            body.findViewById(R.id.progress).setVisibility(View.GONE);
        }
    }

    void localNetworkHelp(boolean denied, Runnable request) {
        TextView help = (TextView) inflater.inflate(R.layout.network_help, body, false);
        if (denied) help.setText(R.string.local_denied);
        body.addView(help);
        if (!denied) action(R.string.local_network, false, request);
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

    void action(int label, boolean primary, Runnable click) {
        Button button = (Button) inflater.inflate(primary ? R.layout.primary : R.layout.action, body, false);
        button.setText(label);
        button.setOnClickListener(v -> click.run());
        body.addView(button);
    }

    void show(ViewGroup parent, int direction) {
        if (parent.getChildCount() != 0) parent.getChildAt(0).animate().cancel();
        parent.removeAllViews();
        page.setAlpha(1f);
        page.setTranslationX(0);
        parent.addView(page);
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
