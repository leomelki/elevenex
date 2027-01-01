package app.elevenex.phone;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.UUID;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import static app.elevenex.phone.PhoneChecks.check;

/** A disposable Keystore entry and a private directory, including the vault's staging file. */
final class DeviceChecks {
    static void run(Context context) throws Exception {
        String alias = "trial-" + UUID.randomUUID();
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        check(!store.containsAlias(alias), "Fresh test alias");
        Path directory = Files.createTempDirectory(context.getCacheDir().toPath(), "trial-");
        Path file = directory.resolve("vault");
        try {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(alias,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            SecretKey key = generator.generateKey();
            check(key.getEncoded() == null, "Non-exportable Android key");
            EncryptedVault first = new EncryptedVault(file, create -> key);
            check(first.read() == null, "Empty test vault");
            String value = "Disposable navigation \u2603";
            first.write(value);
            byte[] sealed = Files.readAllBytes(file);

            EncryptedVault reopened = new EncryptedVault(file, create -> {
                KeyStore fresh = KeyStore.getInstance("AndroidKeyStore");
                fresh.load(null);
                return (SecretKey) fresh.getKey(alias, null);
            });
            check(value.equals(reopened.read()), "Reopen with a freshly retrieved key");
            reopened.write(value);
            check(!Arrays.equals(sealed, Files.readAllBytes(file)), "Randomized vault encryption");
            sealed[sealed.length - 1] ^= 1;
            Files.write(file, sealed);
            try {
                reopened.read();
                throw new AssertionError("Corrupt vault accepted");
            } catch (GeneralSecurityException expected) {
                check(Arrays.equals(sealed, Files.readAllBytes(file)), "Preserve failed vault");
            }
            reopened.write(null);
            check(reopened.read() == null, "Erase test value");
        } finally {
            try {
                store.deleteEntry(alias);
                check(!store.containsAlias(alias), "Remove test key");
            } finally {
                Files.deleteIfExists(directory.resolve("connect.tmp"));
                Files.deleteIfExists(file);
                Files.delete(directory);
            }
        }
    }
}
