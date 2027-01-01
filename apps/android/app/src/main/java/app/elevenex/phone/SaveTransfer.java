package app.elevenex.phone;

import java.io.IOException;
import java.util.Arrays;
import java.util.concurrent.Executor;
import java.util.function.LongSupplier;

import static app.elevenex.phone.ExportEvent.*;

/** One reviewed claim. Transitions run on main. Only the provider and its cancellation run off main. */
final class SaveTransfer {
    static final long LIFETIME_MS = 180_000;
    enum Result { CANCELLED, FAILED, UNKNOWN, SAVED }
    private enum Phase { REVIEW, CLAIMING, PICKER, RETURNED, READING, WRITING, ENDING, DONE }

    interface Host {
        boolean foreground();
        boolean current();
        boolean send(String command);
        void pick();
        void done(Result result);
    }

    interface Target {
        void open() throws IOException;
        void write(byte[] bytes, int start, int count) throws IOException;
        boolean complete() throws IOException;
        // May race a blocking open or write. Must interrupt it and close the descriptor.
        void abort();
    }

    private final Offer offer;
    private final Host host;
    private final LongSupplier clock;
    private final long deadline;
    private final Executor io;
    private final Executor main;
    private final Executor cleanup;
    private Phase phase = Phase.REVIEW;
    private int offset;
    private Target target;
    private boolean left;
    private volatile boolean stopped;
    private volatile boolean attempted;
    private Result outcome;

    SaveTransfer(Offer offer, Host host, LongSupplier clock, Executor io, Executor main, Executor cleanup) {
        this.offer = offer;
        this.host = host;
        this.clock = clock;
        this.deadline = clock.getAsLong() + LIFETIME_MS;
        this.io = io;
        this.main = main;
        this.cleanup = cleanup;
    }

    private boolean live() {
        return !stopped && host.current() && clock.getAsLong() < deadline;
    }

    private boolean ready() {
        if (live() && host.foreground()) return true;
        cancel();
        return false;
    }

    void approve() {
        if (phase != Phase.REVIEW || !ready()) return;
        phase = Phase.CLAIMING;
        send("claim", "");
    }

    void event(ExportEvent event) {
        if (phase == Phase.DONE) return;
        if (!offer.claim().equals(event.claim())) {
            cancel();
            return;
        }
        if (event instanceof Ended end) {
            Result result = switch (end.status()) {
                case "saved" -> outcome == Result.SAVED ? Result.SAVED : Result.UNKNOWN;
                case "failed" -> attempted ? Result.UNKNOWN : Result.FAILED;
                case "unknown" -> Result.UNKNOWN;
                default -> attempted ? Result.UNKNOWN : Result.CANCELLED;
            };
            done(result);
        } else if (event instanceof Claimed claim && phase == Phase.CLAIMING && claim.total() == offer.total()) {
            if (!ready()) return;
            phase = Phase.PICKER;
            host.pick();
        } else if (event instanceof Chunk chunk && phase == Phase.READING
                && chunk.total() == offer.total() && chunk.offset() == offset) {
            if (!ready()) return;
            phase = Phase.WRITING;
            io.execute(() -> write(chunk.bytes()));
        } else {
            cancel();
        }
    }

    void pause() {
        if (phase == Phase.PICKER && !left) left = true;
        else cancel();
    }

    void lostFocus() {
        if (phase == Phase.READING || phase == Phase.WRITING) cancel();
    }

    void returned(Target selected) {
        if (phase != Phase.PICKER || !left || !live() || selected == null) {
            cancel();
            return;
        }
        phase = Phase.RETURNED;
        target = selected;
        resume();
    }

    // Activity result, focus, resume and device verification can arrive in different orders.
    void resume() {
        if (phase == Phase.ENDING || phase == Phase.DONE) return;
        if (!live()) cancel();
        else if (phase == Phase.RETURNED && host.foreground()) read();
    }

    private void read() {
        if (!ready()) return;
        phase = Phase.READING;
        send("read", ",\"offset\":" + offset);
    }

    private void write(byte[] bytes) {
        try {
            // The first synchronous read rechecks the Rust reservation after the picker.
            // Do not open a truncating descriptor until it actually delivers that chunk.
            if (!live()) return;
            if (offset == 0) target.open();
            // Limit the amount already in a provider call when an invalidation arrives.
            for (int i = 0; i < bytes.length; i += 16384) {
                if (!live()) return;
                attempted = true;
                target.write(bytes, i, Math.min(16384, bytes.length - i));
            }
            if (!live()) return;
            if (offset + bytes.length == offer.total()) {
                Result result = target.complete() ? Result.SAVED : Result.UNKNOWN;
                main.execute(() -> finish(result));
            } else {
                main.execute(() -> {
                    offset += bytes.length;
                    read();
                });
            }
        } catch (IOException | RuntimeException failure) {
            main.execute(() -> finish(attempted ? Result.UNKNOWN : Result.FAILED));
        } finally {
            Arrays.fill(bytes, (byte) 0);
        }
    }

    void failed() {
        // An invalid picker result can arrive before onResume. No read is needed.
        if (phase == Phase.PICKER && live()) finish(Result.FAILED);
        else cancel();
    }

    private void finish(Result result) {
        if (phase != Phase.PICKER && !ready()) return;
        phase = Phase.ENDING;
        outcome = result;
        String value = switch (result) {
            case SAVED -> "saved";
            case FAILED -> "failed";
            default -> "unknown";
        };
        send("finish", ",\"outcome\":\"" + value + "\"");
    }

    private void send(String operation, String extra) {
        if (!host.send("{\"type\":\"export-" + operation + "\",\"claimId\":\"" + offer.claim() + "\"" + extra + "}")) {
            done(attempted ? Result.UNKNOWN : Result.FAILED);
        }
    }

    static String cancellation(Offer offer) {
        return "{\"type\":\"export-cancel\",\"claimId\":\"" + offer.claim() + "\"}";
    }

    void cancel() {
        if (phase == Phase.DONE) return;
        stopped = true;
        if (phase != Phase.ENDING) host.send(cancellation(offer));
        // Opening with truncation may already have changed the document, even before write().
        if (outcome == Result.FAILED) done(Result.FAILED);
        else done(attempted || phase == Phase.WRITING ? Result.UNKNOWN : Result.CANCELLED);
    }

    private void done(Result result) {
        stopped = true;
        phase = Phase.DONE;
        if (target != null && result != Result.SAVED) cleanup.execute(target::abort);
        host.done(result);
    }
}
