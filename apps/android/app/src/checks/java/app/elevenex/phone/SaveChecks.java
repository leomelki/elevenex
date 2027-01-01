package app.elevenex.phone;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import static app.elevenex.phone.ExportEvent.*;
import static app.elevenex.phone.SaveTransfer.Result;

/** Deterministic main/provider interleavings. No Android, provider, storage or network. */
final class SaveChecks implements SaveTransfer.Host, SaveTransfer.Target {
    private static final String CLAIM = "a".repeat(64);
    private static final String SCOPE = "12345678-9abc-4def-b012-3456789abcde";
    private static final int TOTAL = CHUNK + 1;
    private static final Offer OFFER = new Offer(CLAIM, "box", 80, SCOPE, new Download(4, null),
            "../not-a-filename.exe", "download-4.bin", "application/octet-stream", TOTAL);
    private final ArrayDeque<Runnable> io = new ArrayDeque<>();
    private final ArrayDeque<Runnable> main = new ArrayDeque<>();
    private final List<String> commands = new ArrayList<>();
    private final ByteArrayOutputStream output = new ByteArrayOutputStream();
    private long time;
    private boolean foreground = true;
    private boolean current = true;
    private boolean accepted = true;
    private int picks;
    private boolean opened;
    private boolean aborted;
    private boolean complete;
    private String error = "";
    private Result result;
    private final SaveTransfer transfer;
    private final int total;

    private SaveChecks() { this(OFFER); }

    private SaveChecks(Offer offer) {
        total = offer.total();
        transfer = new SaveTransfer(offer, this, () -> time, io::add, main::add, Runnable::run);
    }

    public boolean foreground() { return foreground; }
    public boolean current() { return current; }
    public boolean send(String command) { commands.add(command); return accepted; }
    public void pick() { picks++; }
    public void done(Result status) {
        check(result == null);
        result = status;
    }
    public void open() throws IOException {
        check(foreground && !aborted && !opened);
        if (error.equals("open")) throw new IOException();
        opened = true;
    }
    public void write(byte[] bytes, int start, int count) throws IOException {
        check(foreground && opened && !aborted && !complete);
        output.write(bytes, start, count);
        if (error.equals("partial")) throw new IOException();
        if (error.equals("interrupt")) transfer.pause();
    }
    public boolean complete() throws IOException {
        check(!aborted && output.size() == total);
        if (error.equals("close")) throw new IOException();
        complete = true;
        return !error.equals("pipe");
    }
    public void abort() { aborted = true; }

    private static String command(String kind, String tail) {
        return "{\"type\":\"export-" + kind + "\",\"claimId\":\"" + CLAIM + "\"" + tail + "}";
    }

    private static SaveChecks picker() {
        SaveChecks s = new SaveChecks();
        s.transfer.approve();
        s.transfer.approve();
        check(s.picks == 0 && s.commands.equals(List.of(command("claim", ""))));
        s.transfer.event(new Claimed(CLAIM, TOTAL));
        check(s.picks == 1);
        s.foreground = false;
        s.transfer.pause();
        return s;
    }

    private void unlock() {
        foreground = true;
        transfer.resume();
        transfer.resume();
    }

    private void step() {
        check(io.size() == 1);
        io.remove().run();
        while (!main.isEmpty()) main.remove().run();
    }

    private static SaveChecks reading() {
        SaveChecks s = picker();
        s.transfer.returned(s);
        s.transfer.resume();
        check(s.io.isEmpty() && s.commands.size() == 1);
        s.unlock();
        check(!s.opened && s.commands.get(1).equals(command("read", ",\"offset\":0")));
        return s;
    }

    private static Chunk first() {
        byte[] bytes = new byte[CHUNK];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) i;
        return new Chunk(CLAIM, TOTAL, 0, bytes);
    }

    private static Chunk last() {
        return Chunk.decode(CLAIM, TOTAL, CHUNK, "/w==");
    }

    static void run() {
        check(OFFER.matches("box", new MachineOrigin(80)) && !OFFER.matches("Box", new MachineOrigin(80))
                && !OFFER.matches("box", new MachineOrigin(81)));
        SaveChecks s = reading();
        s.transfer.event(first());
        check(s.commands.size() == 2 && s.output.size() == 0);
        s.step();
        check(s.commands.get(2).equals(command("read", ",\"offset\":" + CHUNK)));
        s.transfer.event(last());
        s.step();
        byte[] expected = Arrays.copyOf(first().bytes(), TOTAL);
        expected[CHUNK] = -1;
        check(Arrays.equals(s.output.toByteArray(), expected) && s.complete && s.result == null);
        check(s.commands.get(3).equals(command("finish", ",\"outcome\":\"saved\"")));
        s.transfer.event(new Ended(CLAIM, "saved"));
        check(s.result == Result.SAVED && !s.aborted);

        s = picker();
        s.unlock();
        check(s.io.isEmpty());
        s.transfer.returned(s);
        s.transfer.event(first());
        s.transfer.cancel();
        s.step();
        check(!s.opened && s.aborted && s.result == Result.UNKNOWN);
        s = picker();
        s.transfer.event(new Ended(CLAIM, "expired"));
        s.transfer.returned(s);
        s.unlock();
        check(s.io.isEmpty() && s.result == Result.CANCELLED);
        s = picker();
        s.transfer.returned(null);
        check(s.commands.get(1).equals(command("cancel", "")));
        s = picker();
        s.time = 180000;
        s.transfer.returned(s);
        s.unlock();
        check(s.io.isEmpty() && s.result == Result.CANCELLED);

        for (ExportEvent event : List.of(last(), new Chunk("b".repeat(64), TOTAL, 0, first().bytes()),
                new Chunk(CLAIM, TOTAL + 1, 0, first().bytes()), new Claimed(CLAIM, TOTAL))) {
            s = reading();
            s.transfer.event(event);
            check(s.aborted && s.result == Result.CANCELLED && s.io.isEmpty());
        }
        s = reading();
        s.transfer.event(first());
        s.transfer.event(first());
        s.step();
        check(s.aborted && s.output.size() == 0);
        s = reading();
        s.transfer.event(first());
        s.transfer.lostFocus();
        s.step();
        check(s.output.size() == 0 && s.aborted);
        s = reading();
        s.transfer.event(first());
        s.current = false;
        s.step();
        check(!s.opened && s.output.size() == 0);
        s.transfer.event(new Ended(CLAIM, "unknown"));
        check(s.aborted && s.result == Result.UNKNOWN);

        s = new SaveChecks();
        s.accepted = false;
        s.transfer.approve();
        s.transfer.event(new Claimed(CLAIM, TOTAL));
        check(s.commands.size() == 1 && s.result == Result.FAILED && s.picks == 0);
        s = new SaveChecks();
        s.transfer.approve();
        s.transfer.event(new Claimed(CLAIM, TOTAL - 1));
        check(s.result == Result.CANCELLED && s.picks == 0);
        s = picker();
        s.error = "open";
        s.unlock();
        s.transfer.returned(s);
        s.transfer.event(first());
        s.step();
        check(s.commands.get(2).equals(command("finish", ",\"outcome\":\"failed\"")));
        s.transfer.event(new Ended(CLAIM, "failed"));
        check(s.aborted && s.result == Result.FAILED);
        for (String error : List.of("partial", "close", "pipe", "interrupt")) {
            s = reading();
            s.error = error;
            s.transfer.event(first());
            s.step();
            if (s.output.size() == CHUNK) {
                s.transfer.event(last());
                s.step();
            }
            if (!error.equals("interrupt")) {
                check(s.commands.get(s.commands.size() - 1).equals(command("finish", ",\"outcome\":\"unknown\"")));
                s.transfer.event(new Ended(CLAIM, "unknown"));
            } else check(s.output.size() == 16384);
            check(s.aborted && s.result == Result.UNKNOWN);
        }
        byte[] report = "# Café\r\n\n   📁\n".getBytes(StandardCharsets.UTF_8);
        s = new SaveChecks(new Offer(CLAIM, "box", 80, SCOPE, new Report(4, "notes", 7),
                "Notes", "report-notes-r7.txt", "text/plain", report.length));
        s.transfer.approve();
        s.transfer.event(new Claimed(CLAIM, report.length));
        s.transfer.pause();
        s.transfer.returned(s);
        s.transfer.event(new Chunk(CLAIM, report.length, 0, report.clone()));
        s.step();
        check(Arrays.equals(s.output.toByteArray(), report) && s.commands.size() == 3 && s.result == null);
        s.transfer.event(new Ended(CLAIM, "saved"));
        check(s.result == Result.SAVED);
        System.out.println("Passed Files claim, picker, lifecycle, multi-chunk and provider checks");
    }

    private static void check(boolean valid) {
        if (!valid) throw new AssertionError("Save policy");
    }
}
