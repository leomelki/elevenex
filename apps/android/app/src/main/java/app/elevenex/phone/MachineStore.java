package app.elevenex.phone;

import android.content.SharedPreferences;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Device-private metadata. WebView owns the one active site's cookies and drafts. */
final class MachineStore {
    static final int LIMIT = 12;
    private static final String SAVED = "machines";
    private static final String OWNER = "webOwner";
    private static final String RESUME = "resume";
    private static final String LOCK = "lock";
    private static final String CLEAR_PENDING = "clearPending";
    private final SharedPreferences preferences;

    MachineStore(SharedPreferences preferences) {
        this.preferences = preferences;
    }

    List<MachineOrigin> machines() {
        Set<MachineOrigin> saved = new LinkedHashSet<>();
        for (String address : preferences.getStringSet(SAVED, Set.of())) {
            MachineOrigin machine = MachineOrigin.fromAddress(address);
            if (machine != null) saved.add(machine);
            if (saved.size() == LIMIT) break;
        }
        List<MachineOrigin> machines = new ArrayList<>(saved);
        MachineOrigin owner = owner();
        machines.sort(Comparator.comparing((MachineOrigin m) -> !m.equals(owner))
                .thenComparing(m -> m.authority));
        return machines;
    }

    MachineOrigin owner() {
        return MachineOrigin.fromAddress(preferences.getString(OWNER, null));
    }

    MachineOrigin returningMachine() {
        MachineOrigin last = owner();
        return !needsClear() && last != null && preferences.getBoolean(RESUME, false) && machines().contains(last)
                ? last : null;
    }

    void select(MachineOrigin machine) {
        MachineOrigin previous = owner();
        if (needsClear() || (previous != null && !previous.equals(machine))) {
            throw new IllegalStateException("Clear the previous WebView session first");
        }
        Set<String> saved = new LinkedHashSet<>();
        for (MachineOrigin item : machines()) saved.add(item.origin);
        if (saved.size() >= LIMIT && !saved.contains(machine.origin)) {
            throw new IllegalStateException("Machine list is full");
        }
        saved.add(machine.origin);
        preferences.edit().putStringSet(SAVED, saved).putString(OWNER, machine.origin)
                .putBoolean(RESUME, false).apply();
    }

    void setReturnToWorkspace(boolean resume) {
        preferences.edit().putBoolean(RESUME, resume).apply();
    }

    void disconnect(MachineOrigin machine, boolean forget) {
        SharedPreferences.Editor change = preferences.edit();
        if (forget) {
            Set<String> saved = new LinkedHashSet<>();
            for (MachineOrigin item : machines()) {
                if (!item.equals(machine)) saved.add(item.origin);
            }
            change.putStringSet(SAVED, saved);
        }
        if (machine.equals(owner())) {
            // Survive process death between forgetting an address and WebView's async callback.
            change.remove(OWNER).remove(RESUME).putBoolean(CLEAR_PENDING, true);
        }
        change.apply();
    }

    boolean needsClear() {
        return preferences.getBoolean(CLEAR_PENDING, false);
    }

    void cleared() {
        preferences.edit().remove(CLEAR_PENDING).apply();
    }

    boolean lockEnabled() {
        return preferences.getBoolean(LOCK, false);
    }

    void setLock(boolean enabled) {
        preferences.edit().putBoolean(LOCK, enabled).apply();
    }
}
