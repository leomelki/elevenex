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
        check("github".equals(new JSONObject(ConnectProtocol.signIn(false)).get("provider")), "Provider");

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
        } finally {
            Files.deleteIfExists(file);
            Files.deleteIfExists(directory);
        }
        launchRequest();
        System.out.println("Passed JNI, protocol, store acknowledgement, cancellation and loopback checks");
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
