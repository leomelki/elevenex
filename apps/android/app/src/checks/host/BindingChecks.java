package app.elevenex.phone;

import org.json.JSONException;
import org.json.JSONObject;

import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import static app.elevenex.phone.NativeMobile.*;

public final class BindingChecks {
    public static void main(String[] args) throws Exception {
        byte[] value = utf8("téléphone 🔐");
        long h = create(value, null);
        check(h == 0xfedcba9800000001L && send(h, value), "64-bit handle and UTF-8");
        check(create(value, new byte[]{1, 0, 0}) == 0 && !send(h, new byte[]{1}), "Reject bad C strings");
        check(next(h, 0) == null, "Timeout");
        ConnectProtocol.Store store = (ConnectProtocol.Store) ConnectProtocol.parse(next(h, 250));
        check(store.id() == 42 && "téléphone 🔐".equals(store.value()) && next(h, 250) == null, "Free");
        close(h);
        check(!send(h, value) && create(value, value) == h, "Close and reload");
        close(h);

        String event = "{\"type\":\"workspace\",\"id\":\"box\",\"name\":\"Build\",\"port\":1234,\"launch\":\""
                + "a".repeat(64) + "\"}";
        ConnectProtocol.Launch launch = (ConnectProtocol.Launch) parse(event);
        check(launch.origin().root().equals("http://127.0.0.1:1234/phone/"), "Launch");
        for (String invalid : new String[]{event.replace("1234", "0"), event.replace("1234", "65536"),
                event.replace("1234", "1.5"), event.replace("aaaa", "AAAA"), "{\"type\":\"store\",\"id\":1}",
                "{\"type\":\"browser\",\"url\":\"https://connect.elevenex.app/\"}"}) {
            try {
                parse(invalid);
                throw new AssertionError("Invalid event accepted");
            } catch (JSONException expected) { /* closed */ }
        }
        check(((ConnectProtocol.Store) parse("{\"type\":\"store\",\"id\":0,\"value\":null}")).value() == null,
                "Explicit tombstone");
        login();
        exports();

        Path directory = Files.createTempDirectory("connect-client");
        Path file = directory.resolve("vault");
        SecretKey key = KeyGenerator.getInstance("AES").generateKey();
        EncryptedVault vault = new EncryptedVault(file, create -> key);
        AtomicBoolean delivered = new AtomicBoolean();
        try {
            ConnectClient client = new ConnectClient(directory, vault, Runnable::run,
                    received -> delivered.set(received instanceof ConnectProtocol.State), () -> {
                        throw new AssertionError("Unexpected client failure");
                    });
            Thread worker = new Thread(client);
            worker.setDaemon(true);
            worker.start();
            for (int i = 0; i < 200 && !delivered.get(); i++) Thread.sleep(10);
            client.close();
            worker.join(2000);
            check(delivered.get() && !worker.isAlive() && !send(h, value), "Store ack, event, cleanup");
            check("téléphone 🔐".equals(vault.read()), "Stored before ack");
            AtomicBoolean stopped = new AtomicBoolean();
            EncryptedVault denied = new EncryptedVault(directory.resolve("blocked"), create -> {
                throw new IOException("private");
            });
            ConnectClient failed = new ConnectClient(directory, denied, Runnable::run, received -> {
                throw new AssertionError("Unexpected event after failed write");
            }, () -> stopped.set(true));
            failed.run();
            check(failed.storageFailed() && stopped.get() && !failed.send(ConnectProtocol.REFRESH),
                    "Storage failure closes the controller and exposes only the recovery flag");
        } finally {
            Files.deleteIfExists(file);
            Files.deleteIfExists(directory);
        }
        launchRequest();
        System.out.println("Passed JNI, protocol, store acknowledgement, cancellation and loopback checks");
    }

    private static void login() throws Exception {
        String code = "1234-5678-90AB-CDEF";
        for (boolean value : new boolean[]{true, false}) {
            JSONObject start = new JSONObject(ConnectProtocol.signIn(value));
            check(start.length() == 4 && start.get("type").equals("sign-in")
                    && start.get("provider").equals(value ? "google" : "github")
                    && start.get("name").equals("Android phone") && start.get("waitForBrowser").equals(true),
                    "Browser opt-in");
            JSONObject signal = new JSONObject(ConnectProtocol.loginVisible(code, value));
            check(signal.length() == 3 && signal.get("type").equals("login-visible")
                    && signal.get("code").equals(code) && signal.get("visible").equals(value), "Login visibility");
        }
        String failure = """
                {"type":"state","phase":"signed-out","devices":[],"error":"private","loginIssue":"%s"}""";
        for (ConnectState.LoginIssue issue : ConnectState.LoginIssue.values()) {
            String wire = issue.name().toLowerCase(java.util.Locale.ROOT).replace('_', '-');
            ConnectState snapshot = ((ConnectProtocol.State) parse(failure.formatted(wire))).snapshot();
            check(snapshot.error() && snapshot.loginIssue() == issue && !snapshot.toString().contains("private"),
                    "Only known recovery reasons");
        }
        for (String event : new String[]{failure.formatted(code), failure.formatted("private"),
                failure.formatted("expired").replace("signed-out", "pending"),
                failure.formatted("expired").replace("\"private\"", "null"),
                "{\"type\":\"state\",\"phase\":\"signed-out\",\"devices\":[],\"error\":\"private\"}"}) {
            ConnectState snapshot = ((ConnectProtocol.State) parse(event)).snapshot();
            check(snapshot.loginIssue() == ConnectState.LoginIssue.UNKNOWN && !snapshot.toString().contains("private")
                    && !snapshot.toString().contains(code), "Redact unknown or misplaced sign-in details");
        }
    }

    private static void exports() throws Exception {
        var device = new ConnectState.Device("box", "Build", "AAAA-BBBB-CCCC-DDDD",
                ConnectState.Host.SERVER, false, false, true);
        check(!new JSONObject(ConnectProtocol.open(device, false)).has("exports")
                && new JSONObject(ConnectProtocol.open(device, true)).get("exports").equals(true), "Opt in");
        String header = "{\"type\":\"export\",\"claimId\":\"" + "a".repeat(64) + "\",";
        String report = header + """
                "event":"offer","machineId":"box","port":4242,"scopeId":"12345678-9abc-4def-b012-3456789abcde",
                "source":{"kind":"artefact","taskId":4,"artefactId":"notes","revision":7},
                "label":"../spoof.pdf","basename":"report-notes-r7.txt","mime":"text/plain","total":524288}""";
        String download = report.replace("\"artefactId\":\"notes\",\"revision\":7", "\"origin\":null")
                .replace("artefact", "download").replace("report-notes-r7.txt", "download-4.bin")
                .replace("text/plain", "application/octet-stream").replace("524288", "33554432");
        check(((ConnectProtocol.Export) parse(report)).value() instanceof ExportEvent.Offer offer
                && offer.source() instanceof ExportEvent.Report && offer.basename().equals("report-notes-r7.txt"),
                "Pinned report");
        check(((ConnectProtocol.Export) parse(download)).value() instanceof ExportEvent.Offer offer
                && offer.source() instanceof ExportEvent.Download site && site.origin() == null, "Unknown site");
        parse(download.replace("null", "\"https://example.test:8080\""));
        parse(header + "\"event\":\"claimed\",\"total\":1}");
        parse(header + "\"event\":\"ended\",\"status\":\"expired\"}");
        String chunk = header + "\"event\":\"chunk\",\"total\":1,\"offset\":0,\"base64\":\"/w==\"}";
        parse(chunk);
        parse(chunk.replace("total\":1", "total\":196608").replace("/w==", "A".repeat(262144)));
        for (String invalid : new String[]{report.replace("4242", "65536"), report.replace("4242", "0"),
                report.replace("4242", "\"4242\""), report.replace("4242", "4242.0"),
                report.replace("4242", "4242,\"port\":4242"), report.replace("524288", "524289"),
                report.replace("524288", "0"), report.replace("aaaa", "AAAA"), report.replace("b012", "0012"),
                report.replace("notes", "../notes"), report.replace("report-", "other-"),
                report.replace("text/plain", "text/html"), report.replace("spoof", "\\u202espoof"),
                report.replace("spoof", "a".repeat(121)), report.replace("source", "Source"),
                report.replace("taskId", "taskid"), report.replace("revision\":7", "revision\":9007199254740992"),
                report.replace("notes\",", "notes\",\"extra\":1,"), report + "{}",
                download.replace("33554432", "33554433"), download.replace("origin", "Origin"),
                download.replace("null", "false"), download.replace("4.bin", "5.bin"),
                download.replace("null", "NULL"), report.replace("notes", "\\notes"),
                report.replace("notes", "\\qotes"), report.replace("spoof", "\\qpoof"),
                download.replace("origin\":null", "revision\":7"), chunk.replace("0,", "-0,"),
                chunk.replace("/w==", "/w"), chunk.replace("/w==", "/x=="), chunk.replace("/w==", "_w=="),
                chunk.replace("total\":1", "total\":2"), chunk.replace("offset\":0", "offset\":1"),
                chunk.replace("base64", "Base64"), chunk.replace("/w==", "A".repeat(270000))}) {
            reject(invalid);
        }
        for (String origin : new String[]{"https://example.test/", "http://name@site", "file://local",
                "https://x:080", "https://x:65536", "https://x/path", "https://x?secret", "https://x#part"}) {
            reject(download.replace("null", "\"" + origin + "\""));
        }
    }

    private static void reject(String event) throws Exception {
        try {
            parse(event);
            throw new AssertionError("Invalid export accepted");
        } catch (JSONException | IOException | IllegalArgumentException | IllegalStateException expected) {
            // A malformed event terminates this controller without logging its contents.
        }
    }

    private static void launchRequest() throws Exception {
        HttpServer loopback = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger requests = new AtomicInteger();
        String header = "e".repeat(64);
        String agent = "Example ElevenexPhone/1 ElevenexConnect/1";
        loopback.createContext("/", exchange -> {
            try (exchange) {
                int count = requests.incrementAndGet();
                if (!exchange.getRequestURI().toString().equals("/phone/")
                        || !"GET".equals(exchange.getRequestMethod())
                        || !agent.equals(exchange.getRequestHeaders().getFirst("User-Agent"))
                        || !header.equals(exchange.getRequestHeaders().getFirst("X-Elevenex-Launch"))) {
                    exchange.sendResponseHeaders(403, -1);
                } else if (count == 1) {
                    exchange.getResponseHeaders().set("Content-Type", "text/html; charset=utf-8");
                    exchange.getResponseHeaders().set("Content-Security-Policy", "default-src 'self'");
                    exchange.getResponseHeaders().set("Set-Cookie", "fixture=1; HttpOnly");
                    byte[] body = "<html></html>".getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(200, body.length);
                    exchange.getResponseBody().write(body);
                } else {
                    exchange.getResponseHeaders().set("Location", "/elsewhere");
                    exchange.sendResponseHeaders(302, -1);
                }
            }
        });
        loopback.start();
        try {
            MachineOrigin origin = new MachineOrigin(loopback.getAddress().getPort());
            LaunchRequest first = new LaunchRequest();
            LaunchRequest.Document html = first.fetch(origin, header, agent);
            check(html.cookies().size() == 1 && html.headers().containsValue("default-src 'self'")
                    && !html.headers().containsValue("fixture=1; HttpOnly"), "Cookie isolation and CSP");
            try {
                first.fetch(origin, header, agent);
                throw new AssertionError("Replayed launch");
            } catch (IOException expected) {
                check(requests.get() == 1, "Single use");
            }
            try {
                new LaunchRequest().fetch(origin, header, agent);
                throw new AssertionError("Redirected launch");
            } catch (IOException expected) {
                check(requests.get() == 2, "No redirect");
            }
        } finally {
            loopback.stop(0);
        }
    }

    private static ConnectProtocol.Event parse(String json) throws Exception {
        return ConnectProtocol.parse(json.getBytes(StandardCharsets.UTF_8));
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }
}
