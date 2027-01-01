package app.elevenex.phone;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static java.nio.charset.StandardCharsets.US_ASCII;
import static java.nio.charset.StandardCharsets.UTF_8;

/** One guest-only, single-document phone-host trial. No proxy, pairing or general file routes. */
final class WorkspaceFixture implements AutoCloseable {
    interface Assets {
        InputStream open(String path) throws IOException;
    }

    private static final String SCOPE = "ae2f7630-5ef1-4032-88ce-e81434c51e66";
    private static final String API = "/phone/" + SCOPE + "/api/desktop-workspace/";
    private static final String POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    private static final String LAUNCH = "x-elevenex-launch";
    private static final String DOCUMENT = "x-elevenex-document";
    private static final String PHONE = "x-elevenex-phone";
    private static final Set<String> FORBIDDEN = Set.of("cookie", "authorization", "proxy-authorization",
            "transfer-encoding", "content-encoding", "expect", "trailer", "upgrade", "referer");

    private final Assets assets;
    private final ServerSocket listener;
    private final String host;
    private final ExecutorService readers = Executors.newFixedThreadPool(8);
    private final Set<Socket> clients = ConcurrentHashMap.newKeySet();
    private final Thread acceptor = new Thread(this::accept, "Phone trial");
    private final AtomicReference<String> failure = new AtomicReference<>();
    private final AtomicBoolean launched = new AtomicBoolean();
    private final String document = token();
    final String launch = token();
    private boolean restored;
    private boolean opened;
    private boolean streamed;
    private boolean savedMachine;
    private int revision;

    WorkspaceFixture(Assets assets) throws IOException {
        this.assets = assets;
        listener = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
        host = "127.0.0.1:" + listener.getLocalPort();
        acceptor.start();
    }

    MachineOrigin machine() {
        return new MachineOrigin(listener.getLocalPort());
    }

    private static String token() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        StringBuilder text = new StringBuilder(64);
        for (byte b : bytes) text.append(Character.forDigit((b & 255) >> 4, 16))
                .append(Character.forDigit(b & 15, 16));
        return text.toString();
    }

    private void accept() {
        try {
            while (!listener.isClosed()) {
                Socket socket = listener.accept();
                if (clients.size() >= 16) {
                    socket.close();
                    failure.compareAndSet(null, "Too many trial connections");
                    continue;
                }
                clients.add(socket);
                readers.execute(() -> serve(socket));
            }
        } catch (IOException stopped) {
            if (!listener.isClosed()) failure.compareAndSet(null, "Trial listener failed");
        }
    }

    private void serve(Socket socket) {
        try (socket) {
            socket.setSoTimeout(10000);
            DataInputStream input = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
            int first;
            try {
                first = input.read();
            } catch (java.net.SocketTimeoutException idle) {
                return; // No request on this speculative connection.
            }
            if (first < 0) return; // Chromium may release an unused speculative connection.
            StringBuilder head = new StringBuilder();
            head.append((char) first);
            while (head.length() < 4 || head.indexOf("\r\n\r\n", head.length() - 4) < 0) {
                require(head.length() < 16384, "Oversize trial headers");
                head.append((char) input.readUnsignedByte());
            }
            String[] lines = head.toString().split("\r\n");
            String[] request = lines[0].split(" ");
            require(request.length == 3 && request[2].equals("HTTP/1.1") && clean(lines[0]), "Invalid trial request");
            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                require(colon > 0, "Invalid trial header");
                String key = lines[i].substring(0, colon).toLowerCase(Locale.ROOT);
                String value = lines[i].substring(colon + 1).trim();
                require(headers.put(key, value) == null && !FORBIDDEN.contains(key)
                        && !key.startsWith("sec-websocket-") && clean(key)
                        && (!key.startsWith("x-elevenex-") || key.equals(PHONE) || key.equals(LAUNCH) || key.equals(DOCUMENT))
                        && (key.equals(LAUNCH) || key.equals(DOCUMENT) || clean(value)), "Unexpected header or credential");
            }
            boolean get = request[0].equals("GET");
            require(host.equals(headers.get("host"))
                    && headers.getOrDefault("user-agent", "").endsWith(" ElevenexPhone/1 ElevenexConnect/1")
                    && (get && !headers.containsKey("origin") || ("http://" + host).equals(headers.get("origin")))
                    && ("same-origin".equals(headers.getOrDefault("sec-fetch-site", "same-origin"))
                    || request[1].equals("/phone/") && "none".equals(headers.get("sec-fetch-site"))),
                    "Wrong host, origin or agent");
            int length = Integer.parseInt(headers.getOrDefault("content-length", "0"));
            require(get && length == 0 || request[0].equals("POST") && length > 0 && length <= 65536
                    && "application/json".equals(headers.get("content-type")), "Wrong method or body");
            byte[] data = new byte[length];
            input.readFully(data);
            String body = new String(data, UTF_8);
            require(clean(body), "Credential in body");
            dispatch(socket, request[1], headers, body);
        } catch (Exception problem) {
            // Never propagate request bytes, JSON errors, filenames or exception messages.
            if (!listener.isClosed()) failure.compareAndSet(null, "Trial request failed");
        } finally {
            clients.remove(socket);
        }
    }

    private boolean clean(String text) {
        return !text.contains(launch) && !text.contains(document);
    }

    private void require(boolean valid, String reason) throws IOException {
        if (!valid) {
            failure.compareAndSet(null, reason);
            throw new IOException();
        }
    }

    private void dispatch(Socket socket, String path, Map<String, String> headers, String body) throws Exception {
        boolean get = body.isEmpty();
        if (path.equals("/phone/")) {
            require(get && launch.equals(headers.get(LAUNCH)) && !headers.containsKey(DOCUMENT)
                    && !headers.containsKey(PHONE) && "text/html".equals(headers.get("accept"))
                    && launched.compareAndSet(false, true), "Expected one native launch");
            String nonce = token();
            String html = new String(asset("/index.html"), UTF_8);
            require(html.contains("__ELEVENEX_PHONE_NONCE__") && html.contains("<ex-phone-root")
                    && html.contains("</head>") && !html.contains("elevenex-connect"), "Rebuild phone assets");
            html = html.replace("__ELEVENEX_PHONE_NONCE__", nonce)
                    .replace("</head>", "<meta name=\"elevenex-connect\" content=\"" + document + "\"></head>");
            String csp = "default-src 'none'; script-src 'self'; base-uri 'self'; object-src 'none'; "
                    + "frame-ancestors 'none'; form-action 'none'; manifest-src 'self'; font-src 'self'; "
                    + "img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'nonce-"
                    + nonce + "'; connect-src 'self' ws://" + host;
            reply(socket, "text/html; charset=utf-8", csp, html.getBytes(UTF_8));
            return;
        }
        require(launched.get() && !headers.containsKey(LAUNCH), "Launch header replay");
        if (!path.startsWith("/phone/")) {
            require(get && !headers.containsKey(DOCUMENT) && !headers.containsKey(PHONE)
                    && path.matches("/((main|chunk)-[\\w-]{8}\\.js|styles-[\\w-]{8}\\.css|manifest\\.webmanifest"
                    + "|fonts/[\\w-]+\\.(woff2|ttf)|icons/[\\w-]+\\.(svg|png|ico))"), "Untrusted asset request");
            String mime = switch (path.substring(path.lastIndexOf('.') + 1)) {
                case "js" -> "text/javascript";
                case "css" -> "text/css";
                case "woff2" -> "font/woff2";
                case "ttf" -> "font/ttf";
                case "svg" -> "image/svg+xml";
                case "png" -> "image/png";
                case "ico" -> "image/x-icon";
                default -> "application/manifest+json";
            };
            reply(socket, mime, POLICY, asset(path));
            return;
        }
        require(document.equals(headers.get(DOCUMENT)) && "1".equals(headers.get(PHONE)), "Missing document proof");
        if (path.equals(API + "events")) {
            require(get && "text/event-stream".equals(headers.get("accept"))
                    && "trial:0".equals(headers.get("last-event-id")), "Wrong event stream headers");
            synchronized (this) { require(opened && !streamed, "Expected one leased stream"); }
            // Only this authenticated stream can change the initially empty Desk badge.
            String change = "id: trial:1\nevent: change\n"
                    + "data: {\"activity\":{\"attention\":2,\"running\":0,\"projects\":{}}}\n\n";
            reply(socket, "text/event-stream", POLICY, change.getBytes(UTF_8));
            synchronized (this) { streamed = true; }
            try {
                socket.setSoTimeout(0);
                socket.getInputStream().read();
            } catch (SocketException disconnected) {
                // Destroying the WebView can reset a pending stream instead of sending EOF.
            }
            return;
        }
        if (path.equals("/phone/" + SCOPE + "/close")) {
            // Some providers deliver pagehide during destruction. Do not rely on it for cleanup.
            synchronized (this) { require(opened && body.equals("{}"), "Bad lease close"); }
            reply(socket, "", POLICY, new byte[0]);
            return;
        }
        String json = api(path, body);
        reply(socket, "application/json", POLICY, json.getBytes(UTF_8));
    }

    private synchronized String api(String path, String body) throws Exception {
        if (path.equals("/phone/device") && body.isEmpty()) {
            require(!restored, "Duplicate device read");
            restored = true;
            return "{\"revision\":0,\"values\":{}}";
        }
        if (path.equals("/phone/open")) {
            require(restored && !opened && body.equals("{}"), "Expected restore before one lease");
            opened = true;
            return "{\"machineId\":\"trial\",\"name\":\"Trial machine\",\"scope\":{\"id\":\"" + SCOPE
                    + "\",\"backendSha\":\"0000000000000000000000000000000000000000\","
                    + "\"environment\":{\"kind\":\"remote\",\"hostId\":\"trial\"}}}";
        }
        require(opened, "Missing lease");
        if (path.equals("/phone/device")) {
            JSONObject update = new JSONObject(body);
            require(update.getInt("revision") == revision, "Wrong device revision");
            String value = update.getJSONObject("values").getString("elevenex.phone.v1.trial.navigation");
            JSONArray desk = new JSONObject(value).getJSONObject("stacks").getJSONArray("desk");
            savedMachine = "/machine".equals(desk.getString(desk.length() - 1));
            return "{\"revision\":" + ++revision + "}";
        }
        require(body.isEmpty() && path.startsWith(API), "Unexpected trial route");
        if (path.equals(API + "threads?view=attention&limit=12") || path.equals(API + "threads?view=running&limit=12")) {
            return "{\"items\":[],\"nextCursor\":null}";
        }
        String page = "{\"items\":[],\"earlier\":false,\"nextCursor\":null,\"changes\":\"trial:0\",";
        return switch (path.substring(API.length()).split("\\?", 2)[0]) {
            case "projects" -> page + "\"activity\":{\"attention\":0,\"running\":0,\"projects\":{}}}";
            case "tasks" -> page + "\"state\":\"active\"}";
            case "leads" -> "{\"items\":[],\"more\":false,\"running\":[],\"started\":{},\"optionalLeadLimits\":true}";
            default -> throw new IOException();
        };
    }

    private byte[] asset(String path) throws IOException {
        try (InputStream input = assets.open("phone" + path)) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int n;
            while ((n = input.read(buffer)) != -1) bytes.write(buffer, 0, n);
            return bytes.toByteArray();
        }
    }

    private void reply(Socket socket, String mime, String csp, byte[] body) throws IOException {
        String head = "HTTP/1.1 " + (body.length == 0 ? "204 No Content" : "200 OK")
                + "\r\nConnection: close" + (mime.isEmpty() ? "" : "\r\nContent-Type: " + mime)
                + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer"
                + "\r\nCross-Origin-Resource-Policy: same-origin\r\nCross-Origin-Opener-Policy: same-origin"
                + "\r\nX-Frame-Options: DENY\r\nPermissions-Policy: camera=(), microphone=(), geolocation=(), usb=()"
                + "\r\nContent-Security-Policy: " + csp + "\r\n"
                + (mime.equals("text/event-stream") || body.length == 0 ? "" : "Content-Length: " + body.length + "\r\n") + "\r\n";
        socket.getOutputStream().write(head.getBytes(US_ASCII));
        socket.getOutputStream().write(body);
        socket.getOutputStream().flush();
    }

    void checkRequests() {
        if (failure.get() != null) throw new AssertionError(failure.get());
    }

    synchronized boolean streamStarted() {
        return streamed;
    }

    synchronized void verify() {
        checkRequests();
        if (!launched.get() || !restored || !opened || !streamed || !savedMachine) {
            throw new AssertionError("Expected launch, restore, lease, events and saved Machine navigation");
        }
    }

    @Override public void close() throws Exception {
        listener.close();
        acceptor.join(2000);
        for (Socket socket : clients) socket.close();
        readers.shutdownNow();
        if (!readers.awaitTermination(2, TimeUnit.SECONDS) || acceptor.isAlive()) {
            throw new AssertionError("Trial server still active");
        }
    }
}
