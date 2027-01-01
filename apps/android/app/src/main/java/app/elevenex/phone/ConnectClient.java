package app.elevenex.phone;

import org.json.JSONException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.function.Consumer;

/** The worker owns the handle and all persistence. Only send() also runs on the UI thread. */
final class ConnectClient implements Runnable, AutoCloseable {
    private final Path profile;
    private final EncryptedVault vault;
    private final Executor main;
    private final Consumer<ConnectProtocol.Event> events;
    private final Runnable unavailable;
    private volatile long handle;
    private volatile boolean closed;
    private volatile boolean storageFailed;
    private volatile ExportEvent.Offer offered;

    ConnectClient(Path profile, EncryptedVault vault, Executor main,
                  Consumer<ConnectProtocol.Event> events, Runnable unavailable) {
        this.profile = profile;
        this.vault = vault;
        this.main = main;
        this.events = events;
        this.unavailable = unavailable;
    }

    @Override public void run() {
        if (closed) return;
        try {
            Files.createDirectories(profile);
            handle = NativeMobile.create(NativeMobile.utf8(profile.toString()), NativeMobile.utf8(vault.read()));
            if (handle == 0) return;
            ConnectState directory = null;
            while (!closed) {
                byte[] bytes = NativeMobile.next(handle, 250);
                if (bytes == null || closed) continue;
                ConnectProtocol.Event event = ConnectProtocol.parse(bytes);
                // Invalidate before posting to main. A blocked UI must not leave the provider
                // worker writing chunks after the serial reader has seen a revocation.
                if (event instanceof ConnectProtocol.Export export) {
                    if (export.value() instanceof ExportEvent.Offer offer) offered = offer;
                    else if (export.value() instanceof ExportEvent.Ended) offered = null;
                } else if (event instanceof ConnectProtocol.State state) {
                    ConnectState next = state.snapshot();
                    if (offered != null && (directory == null || !Objects.equals(directory.account(), next.account())
                            || !next.canOpen(directory.find(offered.machine())))) offered = null;
                    directory = next;
                } else if (event instanceof ConnectProtocol.Closed || event instanceof ConnectProtocol.Launch) {
                    offered = null;
                }
                if (event instanceof ConnectProtocol.Store store) {
                    boolean ok;
                    try {
                        vault.write(store.value());
                        ok = true;
                    } catch (IOException | GeneralSecurityException | RuntimeException failed) {
                        // The failed acknowledgement closes this reader before a
                        // controller storage issue can reach the sign-in page.
                        storageFailed = true;
                        ok = false;
                    }
                    if (!send(ConnectProtocol.stored(store.id(), ok)) || !ok) return;
                } else {
                    main.execute(() -> {
                        if (!closed) events.accept(event);
                    });
                }
            }
        } catch (IOException | JSONException | GeneralSecurityException | RuntimeException | LinkageError failed) {
            // No raw diagnostics: malformed replies and Keystore exceptions can contain private data.
        } finally {
            offered = null;
            long previous;
            synchronized (this) {
                previous = handle;
                handle = 0;
            }
            if (previous != 0) NativeMobile.close(previous);
            main.execute(() -> {
                if (!closed) unavailable.run();
            });
        }
    }

    boolean storageFailed() {
        return storageFailed;
    }

    boolean current(ExportEvent.Offer offer) {
        return !closed && offered == offer;
    }

    synchronized boolean send(String command) {
        long active = handle;
        return !closed && active != 0 && NativeMobile.send(active, NativeMobile.utf8(command));
    }

    @Override public void close() {
        // next() is bounded. The worker also closes a handle created during cancellation.
        closed = true;
    }
}
