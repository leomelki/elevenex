package app.elevenex.phone;

import android.app.Activity;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.CancellationSignal;

import static android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG;
import static android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL;

/** One framework prompt per activity. Ignore results from canceled or superseded prompts. */
final class DeviceLock {
    private static final int METHODS = BIOMETRIC_STRONG | DEVICE_CREDENTIAL;
    private final Activity activity;
    private CancellationSignal pending;

    DeviceLock(Activity activity) {
        this.activity = activity;
    }

    boolean available() {
        BiometricManager manager = activity.getSystemService(BiometricManager.class);
        return manager != null && manager.canAuthenticate(METHODS) == BiometricManager.BIOMETRIC_SUCCESS;
    }

    void verify(int title, Runnable success, Runnable failure) {
        if (pending != null) return;
        if (!available()) {
            failure.run();
            return;
        }
        CancellationSignal signal = new CancellationSignal();
        pending = signal;
        BiometricPrompt prompt = new BiometricPrompt.Builder(activity)
                .setTitle(activity.getString(title))
                .setAllowedAuthenticators(METHODS)
                .build();
        prompt.authenticate(signal, activity.getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
            @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                if (pending != signal) return;
                pending = null;
                success.run();
            }

            @Override public void onAuthenticationError(int code, CharSequence message) {
                if (pending != signal) return;
                pending = null;
                failure.run();
            }
        });
    }

    void cancel() {
        if (pending == null) return;
        CancellationSignal signal = pending;
        pending = null;
        signal.cancel();
    }
}
