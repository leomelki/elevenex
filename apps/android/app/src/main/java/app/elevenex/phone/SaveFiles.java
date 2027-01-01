package app.elevenex.phone;

import android.app.Activity;
import android.content.Intent;
import android.os.SystemClock;
import android.widget.Button;

import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Owns the secure native page and a single system picker round trip. */
final class SaveFiles implements SaveTransfer.Host {
    private final Activity activity;
    private final PhoneWindow window;
    private final ConnectClient client;
    private final ExportEvent.Offer offer;
    private final BooleanSupplier active;
    private final Consumer<SaveTransfer.Result> dismissed;
    private final int request;
    final SaveTransfer transfer;
    private final Runnable timeout;
    private Button choose;
    private boolean picking;

    SaveFiles(Activity activity, PhoneWindow window, ConnectClient client, ExportEvent.Offer offer,
              int request, BooleanSupplier active, Consumer<SaveTransfer.Result> dismissed) {
        this.activity = activity;
        this.window = window;
        this.client = client;
        this.offer = offer;
        this.request = request;
        this.active = active;
        this.dismissed = dismissed;
        PhoneApplication app = (PhoneApplication) activity.getApplication();
        transfer = new SaveTransfer(offer, this, SystemClock::elapsedRealtime,
                app.saves, activity.getMainExecutor(), app.aborts);
        timeout = transfer::cancel;
    }

    void show(String machine) {
        PhonePage page = new PhonePage(window.nativePage, R.string.save_title,
                activity.getString(R.string.save_machine, machine, offer.source().task()), transfer::cancel, null);
        choose = page.save(offer, () -> {
            choose.setEnabled(false);
            choose.setText(R.string.save_wait);
            transfer.approve();
        }, transfer::cancel);
        window.show(page, 0);
        window.nativePage.postDelayed(timeout, SaveTransfer.LIFETIME_MS);
    }

    @Override public boolean foreground() {
        return active.getAsBoolean() && activity.hasWindowFocus();
    }

    @Override public boolean current() {
        return client.current(offer);
    }

    @Override public boolean send(String command) {
        return client.send(command);
    }

    @Override public void pick() {
        picking = true;
        if (!SaveDocument.launch(activity, offer, request)) {
            picking = false;
            transfer.failed();
        }
    }

    void result(int code, int result, Intent data) {
        if (code != request || !picking) return;
        picking = false;
        if (result == Activity.RESULT_CANCELED) {
            transfer.cancel();
            return;
        }
        SaveDocument document = result == Activity.RESULT_OK
                ? SaveDocument.selected(activity, data, offer.total()) : null;
        if (document == null) {
            transfer.failed();
            return;
        }
        choose.setText(R.string.saving);
        transfer.returned(document);
    }

    @Override public void done(SaveTransfer.Result result) {
        window.nativePage.removeCallbacks(timeout);
        dismissed.accept(result);
    }
}
