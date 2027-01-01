package app.elevenex.phone;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.List;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import static app.elevenex.phone.ConnectState.*;
import static app.elevenex.phone.MachineOrigin.Navigation.*;

public final class PolicyChecks {
    private int count;

    public static void main(String[] args) throws Exception {
        PolicyChecks checks = new PolicyChecks();
        checks.run();
        checks.persistence();
        SaveChecks.run();
        System.out.println("Passed " + checks.count + " Connect, navigation and vault checks");
    }

    int run() {
        MachineOrigin origin = new MachineOrigin(51234);
        String root = "http://127.0.0.1:51234/phone/";
        require(root.equals(origin.root()), "Exact native root");
        for (String invalid : new String[]{null, "", "https://127.0.0.1:51234/", "http://localhost:51234/",
                "http://127.0.0.1:51235/", "http://127.1:51234/", "http://127.0.0.2:51234/",
                "http://127.0.0.1:51234@untrusted.invalid/", "http://127.0.0.1:51234.evil.invalid/",
                "http://user@127.0.0.1:51234/", "http://127.0.0.1:51234\\@evil.invalid/",
                "file:///android_asset/a", "content://docs/a", "data:text/html,test", "intent://studio",
                "https://connect.elevenex.app/", root + "\n", "javascript:void(0)"}) {
            require(!origin.owns(invalid), "Reject foreign origin");
            require(origin.navigation(invalid, true, "GET", false) == BLOCK, "No top-level escape");
            require(origin.navigation(invalid, false, "POST", false) == BLOCK, "No subresource escape");
        }
        String picker = root + "machines";
        require(origin.navigation(picker, true, "GET", false) == MACHINES, "Machines");
        require(origin.navigation(picker, false, "GET", false) != MACHINES, "No subframe action");
        require(origin.navigation(picker, true, "POST", false) == BLOCK, "No picker POST");
        require(origin.navigation(picker, true, "GET", true) == BLOCK, "No picker redirect");
        for (String suffix : List.of("?s", "#s")) {
            require(origin.navigation(picker + suffix, true, "GET", false) == BLOCK, "Exact route only");
        }
        require(origin.navigation(root + "a.js", false, "GET", false) == WORKSPACE, "Workspace asset");
        require(origin.navigation(root + "api", false, "POST", false) == WORKSPACE, "Workspace action");

        String start = "https://connect.elevenex.app/auth/start/abcdefghij1234567890abcdefghij1234567890-_a";
        require(browserUrl(start), "Connect browser");
        for (String invalid : new String[]{null, "", start + "x", start.substring(0, start.length() - 1),
                start + "?", start + "#", start.replace("https", "http"), start.replace(".app", ".app.evil"),
                start.replace(".app", ".app:443"), start.replace("connect.", "user@connect.")}) {
            require(!browserUrl(invalid), "No noncanonical browser URL");
        }
        String code = "1234-5678-90AB-CDEF";
        Device local = new Device("phone", "Phone", code, null, true, false, false);
        Device waiting = new Device("new", "New", code, null, false, true, false);
        Device shared = new Device("server", "Linux", code, Host.SERVER, false, false, true);
        Device offline = new Device("pc", "PC", code, Host.DESKTOP, false, false, false);
        List<Device> devices = List.of(local, waiting, shared, offline);
        ConnectState state = new ConnectState(Phase.ONLINE, "account", true, null, false, devices);
        require(state.canOpen(shared), "Online host");
        require(!state.canOpen(local) && !state.canOpen(waiting) && !state.canOpen(offline), "Open gate");
        Review review = new Review(state.account(), waiting);
        require(review.permits(state, true) && review.permits(state, false), "Exact request");
        require(!new Review(state.account(), local).permits(state, false), "Cannot revoke self");
        require(!new Review(state.account(), shared).permits(state, true), "Cannot approve a member");
        require(!new Review("other", waiting).valid(state), "Account changed");
        Device replaced = new Device("new", "New", "FFFF-FFFF-FFFF-FFFF", null, false, true, false);
        require(!review.valid(new ConnectState(Phase.ONLINE, "account", true, null, false, List.of(replaced))),
                "Changed comparison code");
        ConnectState lost = new ConnectState(Phase.OFFLINE, "account", true, null, true, devices);
        require(!review.valid(lost) && !lost.canOpen(shared), "Offline directory");
        ConnectState pending = new ConnectState(Phase.PENDING, "account", false, code, false, List.of(local));
        require(pending.canConfirm(code) && !pending.canConfirm(replaced.code()), "Confirm current code only");
        require(!state.canConfirm(code), "Wrong phase");
        return count;
    }

    private void persistence() throws Exception {
        Path directory = Files.createTempDirectory("connect-check");
        Path file = directory.resolve("vault");
        SecretKey key = KeyGenerator.getInstance("AES").generateKey();
        EncryptedVault vault = new EncryptedVault(file, create -> key);
        try {
            require(vault.read() == null, "First launch");
            String data = "{\"opaque\":\"téléphone 🔐\"}";
            vault.write(data);
            byte[] first = Files.readAllBytes(file);
            require(!new String(first, StandardCharsets.UTF_8).contains("opaque"), "Ciphertext only");
            vault.write(data);
            require(!Arrays.equals(first, Files.readAllBytes(file)), "Fresh IV");
            require(data.equals(vault.read()), "Round trip");
            first[first.length - 1] ^= 1;
            Files.write(file, first);
            try {
                vault.read();
                throw new AssertionError("Corruption accepted");
            } catch (GeneralSecurityException expected) {
                require(Files.exists(file), "Corruption is not sign-out");
            }
            vault.write(null);
            require(vault.read() == null, "Delete");
        } finally {
            Files.deleteIfExists(file);
            Files.deleteIfExists(directory);
        }
    }

    private void require(boolean valid, String message) {
        if (!valid) throw new AssertionError(message);
        count++;
    }
}
