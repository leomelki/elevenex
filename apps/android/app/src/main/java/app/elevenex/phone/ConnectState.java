package app.elevenex.phone;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/** Only verified Connect snapshots can supply targets for native actions. */
record ConnectState(Phase phase, String account, boolean confirmed, String code,
                    boolean error, List<Device> devices, LoginIssue loginIssue) {
    enum Phase { SIGNED_OUT, SIGNING_IN, PENDING, ONLINE, OFFLINE }
    enum Host { DESKTOP, SERVER }
    enum LoginIssue {
        START, EXPIRED, CLAIM_NETWORK, CLAIM_REFUSED, CLAIM_FORMAT, DIRECTORY_NETWORK,
        DIRECTORY_REFUSED, DIRECTORY_INVALID, STORAGE, LIMITED, UNKNOWN
    }

    ConnectState(Phase phase, String account, boolean confirmed, String code,
                 boolean error, List<Device> devices) {
        this(phase, account, confirmed, code, error, devices, LoginIssue.UNKNOWN);
    }

    private static final Pattern CODE = Pattern.compile("[A-F0-9]{4}(-[A-F0-9]{4}){3}");
    private static final Pattern START = Pattern.compile(
            "https://connect\\.elevenex\\.app/auth/start/[A-Za-z0-9_-]{43}");

    static boolean browserUrl(String url) {
        return url != null && START.matcher(url).matches();
    }

    static boolean label(String text) {
        return text != null && !text.trim().isEmpty() && text.length() <= 160
                && text.codePoints().noneMatch(c -> Character.isISOControl(c)
                || Character.getType(c) == Character.FORMAT);
    }

    record Device(String id, String name, String code, Host host,
                  boolean local, boolean pending, boolean online) {
        Device {
            if (!label(id) || !label(name) || !CODE.matcher(code).matches()
                    || (host != null && (pending || local))) throw new IllegalArgumentException();
        }

        boolean shared() {
            return !pending && !local && host != null;
        }
    }

    ConnectState {
        if (account != null && !label(account) || code != null && !CODE.matcher(code).matches()
                || devices.size() > 32) throw new IllegalArgumentException();
        devices = Collections.unmodifiableList(new ArrayList<>(devices));
        Set<String> ids = new HashSet<>();
        boolean local = false;
        for (Device device : devices) {
            if (!ids.add(device.id()) || device.local() && (local || phase == Phase.ONLINE && device.pending())) {
                throw new IllegalArgumentException();
            }
            local |= device.local();
        }
    }

    Device find(String id) {
        for (Device device : devices) if (device.id().equals(id)) return device;
        return null;
    }

    boolean canOpen(Device device) {
        return phase == Phase.ONLINE && device != null && device.shared() && device.online()
                && device.equals(find(device.id()));
    }

    boolean canConfirm(String displayed) {
        return phase == Phase.PENDING && !confirmed && code != null && code.equals(displayed);
    }

    // Re-check the reviewed identity at the moment of a tap, including after a presence update.
    record Review(String account, Device device) {
        boolean valid(ConnectState state) {
            return state.phase == Phase.ONLINE && Objects.equals(account, state.account)
                    && !device.local() && device.equals(state.find(device.id()));
        }

        boolean permits(ConnectState state, boolean approve) {
            return valid(state) && (!approve || device.pending());
        }
    }
}
