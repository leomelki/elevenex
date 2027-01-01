package app.elevenex.phone;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/** Fetch the shell once outside WebView. Never give Chromium a reusable extra header. */
final class LaunchRequest {
    record Document(byte[] body, List<String> cookies, Map<String, String> headers) {}

    private volatile HttpURLConnection active;
    private volatile boolean cancelled;
    private final AtomicBoolean consumed = new AtomicBoolean();

    Document fetch(MachineOrigin origin, String launch, String agent) throws IOException {
        if (!consumed.compareAndSet(false, true)) throw new IOException("Already launched");
        HttpURLConnection request = (HttpURLConnection) new URL(origin.root()).openConnection(Proxy.NO_PROXY);
        active = request;
        try {
            if (cancelled) throw new IOException();
            request.setInstanceFollowRedirects(false);
            request.setUseCaches(false);
            request.setConnectTimeout(5000);
            request.setReadTimeout(10000);
            request.setRequestProperty("User-Agent", agent);
            request.setRequestProperty("X-Elevenex-Launch", launch);
            request.setRequestProperty("Accept", "text/html");
            request.setRequestProperty("Connection", "close");
            if (request.getResponseCode() != 200) throw new IOException();
            String type = request.getContentType();
            if (type == null || !"text/html".equalsIgnoreCase(type.split(";", 2)[0].trim())) {
                throw new IOException();
            }
            List<String> cookies = new ArrayList<>();
            Map<String, String> headers = new LinkedHashMap<>();
            for (var entry : request.getHeaderFields().entrySet()) {
                String name = entry.getKey();
                if (name == null) continue;
                if ("Set-Cookie".equalsIgnoreCase(name)) cookies.addAll(entry.getValue());
                else if (!"Transfer-Encoding".equalsIgnoreCase(name) && !"Content-Length".equalsIgnoreCase(name)
                        && !"Content-Encoding".equalsIgnoreCase(name) && !"Connection".equalsIgnoreCase(name)) {
                    // Preserve CSP (including nonces) and all response security policies.
                    headers.put(name, String.join(", ", entry.getValue()));
                }
            }
            try (InputStream input = request.getInputStream()) {
                ByteArrayOutputStream html = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    if (cancelled || html.size() + n > 2 * 1024 * 1024) throw new IOException();
                    html.write(buffer, 0, n);
                }
                if (html.size() == 0) throw new IOException();
                return new Document(html.toByteArray(), cookies, headers);
            }
        } finally {
            request.disconnect();
            active = null;
        }
    }

    void cancel() {
        cancelled = true;
        HttpURLConnection request = active;
        if (request != null) request.disconnect();
    }
}
