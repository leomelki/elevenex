package app.elevenex.phone;

import android.util.JsonReader;
import android.util.JsonToken;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static app.elevenex.phone.ConnectState.*;

final class ConnectProtocol {
    interface Event {}
    record State(ConnectState snapshot) implements Event {}
    record Browser(String url) implements Event {}
    record Store(long id, String value) implements Event {}
    record Launch(String id, String name, MachineOrigin origin, String launch) implements Event {}
    record Closed(String id, boolean error) implements Event {}
    record Export(ExportEvent value) implements Event {}

    static Event parse(byte[] event) throws JSONException, IOException {
        // A store may contain an escaped vault. A full export chunk alone encodes to 256 KiB.
        if (event.length > 4 * 1024 * 1024) throw new JSONException("Oversized event");
        String json = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(event)).toString();
        JSONObject data;
        try (JsonReader reader = new JsonReader(new StringReader(json))) {
            data = object(reader, 0);
            if (reader.peek() != JsonToken.END_DOCUMENT) throw new JSONException("Trailing event data");
        }
        return switch (text(data, "type")) {
            case "export" -> {
                if (event.length > 256 * 1024 + 4096) throw new JSONException("Oversized export");
                checkExportTokens(json);
                yield new Export(export(data));
            }
            case "state" -> new State(state(data));
            case "browser" -> {
                String url = text(data, "url");
                if (!browserUrl(url)) throw new JSONException("Invalid browser handoff");
                yield new Browser(url);
            }
            case "store" -> {
                if (!data.has("value")) throw new JSONException("Missing vault operation");
                yield new Store(unsigned(data, "id"), optional(data, "value"));
            }
            case "workspace" -> {
                long port = unsigned(data, "port");
                String token = text(data, "launch");
                String name = text(data, "name");
                if (port < 1 || port > 65535 || !token.matches("[a-f0-9]{64}") || !label(name)) {
                    throw new JSONException("Invalid launch");
                }
                yield new Launch(text(data, "id"), name, new MachineOrigin((int) port), token);
            }
            case "closed" -> new Closed(text(data, "id"), !data.isNull("error"));
            default -> throw new JSONException("Unknown event");
        };
    }

    // Even in strict mode Android's JsonReader accepts NULL and arbitrary backslash escapes.
    // Outside strings this protocol uses only unsigned decimal integers, punctuation and null.
    private static void checkExportTokens(String json) throws JSONException {
        boolean quoted = false;
        for (int i = 0; i < json.length(); i++) {
            char c = json.charAt(i);
            if (c == '"') quoted = !quoted;
            else if (quoted) {
                if (c < 32) throw new JSONException("Unescaped control");
                if (c != '\\') continue;
                char escape = json.charAt(++i);
                if (escape == 'u') {
                    if (!json.substring(i + 1, i + 5).matches("[a-fA-F0-9]{4}")) {
                        throw new JSONException("Invalid Unicode escape");
                    }
                    i += 4;
                } else if ("\"\\/bfnrt".indexOf(escape) < 0) throw new JSONException("Invalid escape");
            } else if (json.startsWith("null", i)) i += 3;
            else if (" \r\n\t{}:,0123456789".indexOf(c) < 0) throw new JSONException("Unexpected token");
        }
    }

    // JSONObject(String) overwrites duplicate fields and accepts non-JSON syntax. The
    // only nested objects on this wire are a device row or the source of an offer.
    private static JSONObject object(JsonReader reader, int depth) throws IOException, JSONException {
        if (depth > 1) throw new JSONException("Nested object");
        JSONObject data = new JSONObject();
        reader.beginObject();
        while (reader.hasNext()) {
            String key = reader.nextName();
            if (key.length() > 32 || data.has(key) || data.length() >= 16) throw new JSONException("Invalid key");
            switch (reader.peek()) {
                case STRING -> data.put(key, reader.nextString());
                case BOOLEAN -> data.put(key, reader.nextBoolean());
                case NULL -> {
                    reader.nextNull();
                    data.put(key, JSONObject.NULL);
                }
                case NUMBER -> {
                    String number = reader.nextString();
                    if (!number.matches("0|[1-9][0-9]{0,18}")) throw new JSONException("Invalid number");
                    data.put(key, Long.parseLong(number));
                }
                case BEGIN_OBJECT -> data.put(key, object(reader, depth + 1));
                case BEGIN_ARRAY -> {
                    if (depth != 0 || !key.equals("devices")) throw new JSONException("Invalid array");
                    reader.beginArray();
                    JSONArray rows = new JSONArray();
                    while (reader.hasNext()) {
                        if (rows.length() >= 32) throw new JSONException("Too many devices");
                        rows.put(object(reader, 1));
                    }
                    reader.endArray();
                    data.put(key, rows);
                }
                default -> throw new JSONException("Invalid event value");
            }
        }
        reader.endObject();
        return data;
    }

    private static void fields(JSONObject data, int count) throws JSONException {
        if (data.length() != count) throw new JSONException("Unexpected fields");
    }

    private static int size(JSONObject data, String key) throws JSONException {
        long n = unsigned(data, key);
        if (n > ExportEvent.MAX) throw new JSONException("Invalid size");
        return (int) n;
    }

    private static ExportEvent export(JSONObject data) throws JSONException {
        String claim = text(data, "claimId");
        return switch (text(data, "event")) {
            case "offer" -> {
                fields(data, 11);
                JSONObject source = data.getJSONObject("source");
                long task = unsigned(source, "taskId");
                ExportEvent.Source from = switch (text(source, "kind")) {
                    case "artefact" -> {
                        fields(source, 4);
                        yield new ExportEvent.Report(task, text(source, "artefactId"), unsigned(source, "revision"));
                    }
                    case "download" -> {
                        fields(source, 3);
                        if (!source.has("origin")) throw new JSONException("Missing origin");
                        yield new ExportEvent.Download(task, optional(source, "origin"));
                    }
                    default -> throw new JSONException("Invalid source");
                };
                yield new ExportEvent.Offer(claim, text(data, "machineId"), size(data, "port"),
                        text(data, "scopeId"), from, text(data, "label"), text(data, "basename"),
                        text(data, "mime"), size(data, "total"));
            }
            case "claimed" -> {
                fields(data, 4);
                yield new ExportEvent.Claimed(claim, size(data, "total"));
            }
            case "chunk" -> {
                fields(data, 6);
                yield ExportEvent.Chunk.decode(claim, size(data, "total"), size(data, "offset"),
                        text(data, "base64"));
            }
            case "ended" -> {
                fields(data, 4);
                yield new ExportEvent.Ended(claim, text(data, "status"));
            }
            default -> throw new JSONException("Invalid export event");
        };
    }

    private static ConnectState state(JSONObject data) throws JSONException {
        Phase phase = switch (text(data, "phase")) {
            case "signed-out" -> Phase.SIGNED_OUT;
            case "signing-in" -> Phase.SIGNING_IN;
            case "pending" -> Phase.PENDING;
            case "online" -> Phase.ONLINE;
            case "offline" -> Phase.OFFLINE;
            default -> throw new JSONException("Invalid phase");
        };
        JSONArray items = data.getJSONArray("devices");
        if (items.length() > 32) throw new JSONException("Invalid directory size");
        List<Device> devices = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            String role = optional(item, "host");
            Host host = role == null ? null : switch (role) {
                case "desktop" -> Host.DESKTOP;
                case "server" -> Host.SERVER;
                default -> throw new JSONException("Invalid host");
            };
            devices.add(new Device(text(item, "id"), text(item, "name"), text(item, "code"),
                    host, flag(item, "local"), flag(item, "pending"), flag(item, "online")));
        }
        boolean confirmed = !data.isNull("confirmed") && flag(data, "confirmed");
        if (phase == Phase.ONLINE && !data.isNull("confirmed") && !confirmed) {
            throw new JSONException("Unconfirmed directory");
        }
        boolean failed = !data.isNull("error");
        LoginIssue issue = phase == Phase.SIGNED_OUT && failed && data.opt("loginIssue") instanceof String value
                ? switch (value) {
                    case "start" -> LoginIssue.START;
                    case "expired" -> LoginIssue.EXPIRED;
                    case "claim-network" -> LoginIssue.CLAIM_NETWORK;
                    case "claim-refused" -> LoginIssue.CLAIM_REFUSED;
                    case "claim-format" -> LoginIssue.CLAIM_FORMAT;
                    case "directory-network" -> LoginIssue.DIRECTORY_NETWORK;
                    case "directory-refused" -> LoginIssue.DIRECTORY_REFUSED;
                    case "directory-invalid" -> LoginIssue.DIRECTORY_INVALID;
                    case "storage" -> LoginIssue.STORAGE;
                    case "limited" -> LoginIssue.LIMITED;
                    default -> LoginIssue.UNKNOWN;
                } : LoginIssue.UNKNOWN;
        return new ConnectState(phase, optional(data, "account"), confirmed, optional(data, "code"),
                failed, devices, issue);
    }

    private static long unsigned(JSONObject data, String key) throws JSONException {
        Object value = data.get(key);
        if (value instanceof Integer i && i >= 0) return i;
        if (value instanceof Long l && l >= 0) return l;
        throw new JSONException("Expected an unsigned integer");
    }

    private static boolean flag(JSONObject data, String key) throws JSONException {
        if (data.get(key) instanceof Boolean b) return b;
        throw new JSONException("Expected a boolean");
    }

    private static String text(JSONObject data, String key) throws JSONException {
        if (data.get(key) instanceof String s && s.indexOf('\0') == -1) return s;
        throw new JSONException("Expected text");
    }

    private static String optional(JSONObject data, String key) throws JSONException {
        return data.isNull(key) ? null : text(data, key);
    }

    static String signIn(boolean google) {
        return new JSONObject(Map.of("type", "sign-in", "provider", google ? "google" : "github",
                "name", "Android phone", "waitForBrowser", true)).toString();
    }

    static String loginVisible(String code, boolean visible) {
        return new JSONObject(Map.of("type", "login-visible", "code", code, "visible", visible)).toString();
    }

    static String confirm(String code) {
        return new JSONObject(Map.of("type", "confirm", "code", code)).toString();
    }

    static String manage(Device device, boolean approve) {
        return new JSONObject(Map.of("type", approve ? "approve" : "revoke",
                "id", device.id(), "code", device.code())).toString();
    }

    static String open(Device device, boolean exports) {
        return new JSONObject(exports ? Map.of("type", "open", "id", device.id(), "exports", true)
                : Map.of("type", "open", "id", device.id())).toString();
    }

    static String stored(long id, boolean ok) {
        return "{\"type\":\"stored\",\"id\":" + id + ",\"ok\":" + ok + "}";
    }

    static final String SIGN_OUT = "{\"type\":\"sign-out\"}";
    static final String REFRESH = "{\"type\":\"refresh\"}";
    static final String DISCONNECT = "{\"type\":\"disconnect\"}";
}
