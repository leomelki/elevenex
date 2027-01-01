package app.elevenex.phone;

import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.GeneralSecurityException;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** One opaque value, authenticated before decoding. A missing key never resets the account. */
final class EncryptedVault {
    interface Keys {
        SecretKey get(boolean create) throws GeneralSecurityException, IOException;
    }

    private static final int IV_BYTES = 12;
    private static final int MAX_BYTES = 4 * 1024 * 1024;
    private final Path file;
    private final Keys keys;

    EncryptedVault(Path file, Keys keys) {
        this.file = file;
        this.keys = keys;
    }

    String read() throws IOException, GeneralSecurityException {
        long size;
        try {
            size = Files.size(file);
        } catch (NoSuchFileException missing) {
            return null;
        }
        if (size < IV_BYTES + 16 || size > MAX_BYTES) throw new IOException("Invalid vault");
        byte[] sealed = Files.readAllBytes(file);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, keys.get(false), new GCMParameterSpec(128, sealed, 0, IV_BYTES));
        byte[] bytes = cipher.doFinal(sealed, IV_BYTES, sealed.length - IV_BYTES);
        return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
    }

    void write(String value) throws IOException, GeneralSecurityException {
        Path staged = file.resolveSibling("connect.tmp");
        Files.deleteIfExists(staged);
        if (value == null) {
            Files.deleteIfExists(file);
            return;
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, keys.get(true));
        byte[] ciphertext = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        if (iv.length != IV_BYTES || ciphertext.length + IV_BYTES > MAX_BYTES) {
            throw new GeneralSecurityException();
        }
        try {
            try (FileOutputStream stream = new FileOutputStream(staged.toFile())) {
                stream.write(iv);
                stream.write(ciphertext);
                stream.getFD().sync();
            }
            Files.move(staged, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(staged);
        }
    }
}
