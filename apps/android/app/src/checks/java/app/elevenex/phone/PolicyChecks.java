package app.elevenex.phone;

import java.util.Collections;

import static app.elevenex.phone.MachineOrigin.Navigation.BLOCK;
import static app.elevenex.phone.MachineOrigin.Navigation.BROWSER;
import static app.elevenex.phone.MachineOrigin.Navigation.MACHINES;
import static app.elevenex.phone.MachineOrigin.Navigation.WORKSPACE;

/** The same assertions run on the host JDK and Android's own URI implementation. */
public final class PolicyChecks {
    private int count;

    public static void main(String[] args) {
        System.out.println("Passed " + new PolicyChecks().run() + " phone policy checks");
    }

    int run() {
        accepts(" HTTPS://Studio.Example.com:443/ ", "https://studio.example.com/");
        accepts("https://work:8443", "https://work:8443/");
        accepts("https://192.168.10.3:65535", "https://192.168.10.3:65535/");
        accepts("https://studio.local", "https://studio.local/");
        accepts("https://xn--bcher-kva.example:1", "https://xn--bcher-kva.example:1/");
        MachineOrigin ipv6 = MachineOrigin.fromAddress("https://[2001:0db8:0:0:0:0:0:1]:8443/");
        require(ipv6 != null && ipv6.owns("https://[2001:db8::1]:8443/desk"), "IPv6 normalization");
        require(!ipv6.owns("https://[2001:db8::1]:443/desk"), "IPv6 port separation");

        String[] unsafe = {
                null, "", " ", "studio.example", "//studio.example", "https:studio",
                "http://studio", "https:/studio", "https:////studio", "ws://studio", "ftp://studio",
                "javascript:alert(1)", "file:///android_asset/a", "content://docs/a",
                "data:text/html,test", "intent://studio", "blob:https://studio/id",
                "https://", "https://@studio", "https://a:b@studio/", "https://host@studio",
                "https://studio%40evil.test", "https://studio%2fevil.test", "https://studio\\@evil.test",
                "https://studio\n@evil", "\thttps://studio", "https://studio\u0000",
                "https://studio:", "https://studio:-1", "https://studio:0", "https://studio:0443",
                "https://studio:+80", "https://studio:65536", "https://studio:99999999999",
                "https://studio.", "https://.studio", "https://a..studio", "https://-studio",
                "https://studio-", "https://_studio", "https://stud io", "https://studiо",
                "https://a\u202eb.example", "https://x\u3002example", "https://127.1",
                "https://127.000.0.1", "https://0x7f000001", "https://2130706433",
                "https://127.0.0.256", "https://127.0.0.0x1", "https://[::1%25lo]",
                "https://[::ffff:127.0.0.1]", "https://[1::2::3]", "https://host.123",
                "https://" + String.join("", Collections.nCopies(64, "a")) + ".test",
                "https://" + String.join("", Collections.nCopies(130, "a.")) + "test"
        };
        MachineOrigin machine = MachineOrigin.fromAddress("https://studio");
        for (String value : unsafe) {
            require(MachineOrigin.fromAddress(value) == null, "Rejected machine " + value);
            require(!machine.owns(value), "Rejected resource " + value);
            require(machine.navigation(value, true, "GET", true, false) == BLOCK,
                    "Rejected external escape " + value);
        }
        for (String tail : new String[]{"/desk", "/phone/machines", "/.", "/%2F", "//", "?", "#",
                "/?token=private", "?pair=12345678", "/#task", "/path?user=someone"}) {
            require(MachineOrigin.fromAddress("https://studio" + tail) == null, "Root only " + tail);
        }

        String route = "https://STUDIO:443/phone/machines";
        require(machine.navigation(route, true, "GET", false, false) == MACHINES, "Picker");
        require(machine.navigation(route, false, "GET", true, false) == WORKSPACE, "Subframe");
        require(machine.navigation(route, true, "POST", true, false) == BLOCK, "Picker POST");
        require(machine.navigation(route, true, "GET", true, true) == BLOCK, "Redirect to picker");
        require(machine.navigation(route + "?x", true, "GET", true, false) == BLOCK, "Picker query");
        require(machine.navigation(route + "#x", true, "GET", true, false) == BLOCK, "Picker fragment");
        for (String path : new String[]{"/", "/desk", "/phone/machines/", "/phone/%6dachines",
                "/PHONE/MACHINES", "/api/client/v1/tasks?from=2", "/#thread/1", "/a:b@host"}) {
            String address = machine.origin + path;
            require(machine.owns(address), "Trusted resource " + path);
            require(machine.navigation(address, true, "GET", false, false) == WORKSPACE, path);
        }
        for (String other : new String[]{"https://studio:8443", "https://studio.example",
                "https://sub.studio", "https://studio-evil", "https://other.example/phone/machines"}) {
            require(!machine.owns(other), "Different origin " + other);
            require(machine.navigation(other, true, "GET", true, false) == BROWSER,
                    "Explicit HTTPS gesture requires browser confirmation");
            require(machine.navigation(other, true, "GET", false, false) == BLOCK, "No gesture");
            require(machine.navigation(other, true, "GET", true, true) == BLOCK, "Redirect");
            require(machine.navigation(other, false, "GET", true, false) == BLOCK, "Foreign frame");
            require(machine.navigation(other, true, "POST", true, false) == BLOCK, "Form");
        }
        return count;
    }

    private void accepts(String address, String root) {
        MachineOrigin machine = MachineOrigin.fromAddress(address);
        require(machine != null && machine.root().equals(root), address);
        require(machine.equals(MachineOrigin.fromAddress(root)), "Round trip " + address);
        require(machine.owns(root), "Owns " + root);
    }

    private void require(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
        count++;
    }
}
