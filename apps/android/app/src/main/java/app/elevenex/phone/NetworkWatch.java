package app.elevenex.phone;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;

import java.util.function.Consumer;

/** A network change is a refresh hint. Connect owns authenticated presence. */
final class NetworkWatch extends ConnectivityManager.NetworkCallback {
    private final ConnectivityManager manager;
    private final Consumer<Boolean> changed;
    private boolean listening;

    NetworkWatch(Context context, Consumer<Boolean> changed) {
        manager = context.getSystemService(ConnectivityManager.class);
        this.changed = changed;
    }

    void start() {
        manager.registerDefaultNetworkCallback(this, new Handler(Looper.getMainLooper()));
        listening = true;
        changed.accept(manager.getActiveNetwork() != null);
    }

    void stop() {
        if (listening) manager.unregisterNetworkCallback(this);
        listening = false;
    }

    @Override public void onAvailable(Network network) {
        if (listening) changed.accept(true);
    }

    @Override public void onLost(Network network) {
        if (listening) changed.accept(false);
    }
}
