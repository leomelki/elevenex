package app.elevenex.phone;

import java.net.URI;
import java.net.URISyntaxException;

final class MachineOrigin {
    enum Navigation { WORKSPACE, MACHINES, BLOCK }
    private final String origin;
    private final int port;

    MachineOrigin(int port) {
        if (port < 1 || port > 65535) throw new IllegalArgumentException();
        this.port = port;
        origin = "http://127.0.0.1" + (port == 80 ? "" : ":" + port);
    }

    int port() { return port; }

    String root() {
        return origin + "/phone/";
    }

    boolean owns(String address) {
        if (address == null || address.length() > 16384 || !address.startsWith(origin + "/")) {
            return false;
        }
        try {
            return new URI(address).getHost() != null;
        } catch (URISyntaxException invalid) {
            return false;
        }
    }

    Navigation navigation(String address, boolean mainFrame, String method, boolean redirect) {
        if (!owns(address)) return Navigation.BLOCK;
        if (!mainFrame) return Navigation.WORKSPACE;
        if (!"GET".equals(method) || redirect) return Navigation.BLOCK;
        String picker = root() + "machines";
        if (picker.equals(address)) return Navigation.MACHINES;
        if (address.startsWith(picker + "?") || address.startsWith(picker + "#")) return Navigation.BLOCK;
        return Navigation.WORKSPACE;
    }
}
