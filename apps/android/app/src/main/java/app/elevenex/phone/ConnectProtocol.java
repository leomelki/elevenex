package app.elevenex.phone;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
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

    static Event parse(byte[] event) throws JSONException, CharacterCodingException {
        String json = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(event)).toString();
        JSONObject data = new JSONObject(json);
        return switch (text(data, "type")) {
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
        return new ConnectState(phase, optional(data, "account"), confirmed, optional(data, "code"),
                !data.isNull("error"), devices);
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
                "name", "Android phone")).toString();
    }

    static String confirm(String code) {
        return new JSONObject(Map.of("type", "confirm", "code", code)).toString();
    }

    static String manage(Device device, boolean approve) {
        return new JSONObject(Map.of("type", approve ? "approve" : "revoke",
                "id", device.id(), "code", device.code())).toString();
    }

    static String open(Device device) {
        return new JSONObject(Map.of("type", "open", "id", device.id())).toString();
    }

    static String stored(long id, boolean ok) {
        return "{\"type\":\"stored\",\"id\":" + id + ",\"ok\":" + ok + "}";
    }

    static final String SIGN_OUT = "{\"type\":\"sign-out\"}";
    static final String REFRESH = "{\"type\":\"refresh\"}";
    static final String DISCONNECT = "{\"type\":\"disconnect\"}";
}
