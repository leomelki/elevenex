package app.elevenex.phone;

import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.UnknownHostException;
import java.util.Locale;
import java.util.Objects;
import java.util.regex.Pattern;

/** Only an HTTPS origin can become a saved machine. Never store a path or a token. */
final class MachineOrigin {
    static final String PICKER_PATH = "/phone/machines";
    private static final Pattern LABEL = Pattern.compile("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?");
    private static final Pattern NUMBER = Pattern.compile("[0-9]+|0x[0-9a-f]*");
    private static final Pattern OCTET = Pattern.compile("0|[1-9][0-9]{0,2}");
    private static final Pattern IPV6 = Pattern.compile("\\[[0-9a-f:]+\\]");

    enum Navigation { WORKSPACE, MACHINES, BROWSER, BLOCK }

    final String authority;
    final String origin;

    private MachineOrigin(String authority) {
        this.authority = authority;
        this.origin = "https://" + authority;
    }

    static MachineOrigin fromAddress(String address) {
        if (address == null || address.length() > 300) return null;
        for (int i = 0; i < address.length(); i++) {
            if (Character.isISOControl(address.charAt(i))) return null;
        }
        URI url = parse(address.trim());
        if (url == null || url.getRawQuery() != null || url.getRawFragment() != null) return null;
        String path = url.getRawPath();
        return "".equals(path) || "/".equals(path) ? fromUrl(url) : null;
    }

    String root() {
        return origin + "/";
    }

    boolean owns(String address) {
        return equals(fromUrl(parse(address)));
    }

    Navigation navigation(String address, boolean mainFrame, String method,
                          boolean gesture, boolean redirect) {
        URI url = parse(address);
        MachineOrigin destination = fromUrl(url);
        if (destination == null) return Navigation.BLOCK;
        if (!mainFrame) return equals(destination) ? Navigation.WORKSPACE : Navigation.BLOCK;
        if (!"GET".equals(method)) return Navigation.BLOCK;
        if (!equals(destination)) {
            return gesture && !redirect ? Navigation.BROWSER : Navigation.BLOCK;
        }
        if (!PICKER_PATH.equals(url.getRawPath())) return Navigation.WORKSPACE;
        return url.getRawQuery() == null && url.getRawFragment() == null && !redirect
                ? Navigation.MACHINES : Navigation.BLOCK;
    }

    private static URI parse(String address) {
        if (address == null || address.length() > 16384 || address.indexOf('\\') >= 0) return null;
        try {
            return new URI(address);
        } catch (URISyntaxException invalid) {
            return null;
        }
    }

    private static MachineOrigin fromUrl(URI url) {
        if (url == null || !"https".equalsIgnoreCase(url.getScheme()) || url.isOpaque()
                || url.getRawUserInfo() != null || url.getHost() == null) return null;
        String authority = url.getRawAuthority();
        if (authority == null || authority.length() > 260) return null;
        for (int i = 0; i < authority.length(); i++) {
            if (authority.charAt(i) > 127) return null;
        }
        int port = url.getPort();
        if (port == 0 || port > 65535) return null;
        String host = url.getHost().toLowerCase(Locale.ROOT);
        String portText = port == -1 ? "" : ":" + port;
        // Reject encoded delimiters, empty/ambiguous ports and differences between URI and WebView.
        if (!(host + portText).equalsIgnoreCase(authority)) return null;
        if (IPV6.matcher(host).matches()) {
            try {
                // URI validated a bracketed numeric literal. No host lookup or zone identifiers.
                InetAddress ip = InetAddress.getByName(host);
                if (!(ip instanceof Inet6Address)) return null;
                host = "[" + ip.getHostAddress() + "]";
            } catch (UnknownHostException invalid) {
                return null;
            }
        } else if (!validHostname(host)) {
            return null;
        }
        return new MachineOrigin(host + (port == 443 ? "" : portText));
    }

    private static boolean validHostname(String host) {
        if (host.length() > 253) return false;
        String[] parts = host.split("\\.", -1);
        for (String part : parts) {
            if (!LABEL.matcher(part).matches()) return false;
        }
        // Chromium also recognizes shortened, hex and octal IPv4. Accept dotted decimal only.
        if (!NUMBER.matcher(parts[parts.length - 1]).matches()) return true;
        if (parts.length != 4) return false;
        for (String part : parts) {
            if (!OCTET.matcher(part).matches() || Integer.parseInt(part) > 255) return false;
        }
        return true;
    }

    @Override public boolean equals(Object other) {
        return other instanceof MachineOrigin machine && authority.equals(machine.authority);
    }

    @Override public int hashCode() {
        return Objects.hashCode(authority);
    }
}
