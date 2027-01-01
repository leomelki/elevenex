package app.elevenex.phone;

import java.net.URI;
import java.util.Base64;
import java.util.Set;

/** Native-only payloads. Validate against the controller's proposals, never derive a path from a label. */
sealed interface ExportEvent {
    int CHUNK = 192 * 1024;
    int MAX = 32 * 1024 * 1024;
    long SAFE = 9007199254740991L;

    String claim();

    sealed interface Source {
        long task();
        String filename();
        String mime();
    }

    record Report(long task, String id, long revision) implements Source {
        public Report {
            require(task > 0 && task <= SAFE && revision > 0 && revision <= SAFE
                    && id.matches("[a-z0-9][a-z0-9-]{0,63}"));
        }

        public String filename() { return "report-" + id + "-r" + revision + ".txt"; }
        public String mime() { return "text/plain"; }
    }

    record Download(long task, String origin) implements Source {
        public Download {
            require(task > 0 && task <= SAFE);
            if (origin != null) {
                require(origin.length() <= 300);
                URI site = URI.create(origin);
                int port = site.getPort();
                require(("http".equals(site.getScheme()) || "https".equals(site.getScheme()))
                        && site.getHost() != null && site.getHost().matches("[a-zA-Z0-9.:\\[\\]-]+")
                        && port <= 65535 && origin.equals(site.getScheme() + "://" + site.getHost()
                        + (port < 0 ? "" : ":" + port)));
            }
        }

        public String filename() { return "download-" + task + ".bin"; }
        public String mime() { return "application/octet-stream"; }
    }

    record Offer(String claim, String machine, int port, String scope, Source source, String label,
                 String basename, String mime, int total) implements ExportEvent {
        public Offer {
            validClaim(claim);
            require(ConnectState.label(machine) && port > 0 && port <= 65535
                    && scope.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
                    && source.filename().equals(basename) && source.mime().equals(mime)
                    && total > 0 && total <= (source instanceof Report ? 512 * 1024 : MAX));
            require(label.length() <= 240 && label.codePointCount(0, label.length()) <= 120
                    && label.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c))
                    && label.codePoints().noneMatch(c -> Character.isISOControl(c)
                    || Character.getType(c) == Character.FORMAT || Character.getType(c) == Character.SURROGATE
                    || c == 0x2028 || c == 0x2029));
        }

        boolean matches(String id, MachineOrigin origin) {
            return machine.equals(id) && port == origin.port();
        }
    }

    record Claimed(String claim, int total) implements ExportEvent {
        public Claimed {
            validClaim(claim);
            require(total > 0 && total <= MAX);
        }
    }

    record Chunk(String claim, int total, int offset, byte[] bytes) implements ExportEvent {
        public Chunk {
            validClaim(claim);
            require(total > 0 && total <= MAX && offset >= 0 && offset < total
                    && offset % CHUNK == 0 && bytes.length == Math.min(CHUNK, total - offset));
        }

        static Chunk decode(String claim, int total, int offset, String encoded) {
            require(encoded.length() <= CHUNK / 3 * 4);
            byte[] bytes = Base64.getDecoder().decode(encoded);
            require(Base64.getEncoder().encodeToString(bytes).equals(encoded));
            return new Chunk(claim, total, offset, bytes);
        }
    }

    record Ended(String claim, String status) implements ExportEvent {
        public Ended {
            validClaim(claim);
            require(Set.of("saved", "failed", "cancelled", "expired", "unknown").contains(status));
        }
    }

    private static void validClaim(String value) {
        require(value.matches("[0-9a-f]{64}"));
    }

    private static void require(boolean valid) {
        if (!valid) throw new IllegalArgumentException("Invalid export");
    }
}
