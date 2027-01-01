package app.elevenex.phone;

import java.nio.charset.StandardCharsets;

final class NativeMobile {
    static {
        System.loadLibrary("elevenex_jni");
    }

    private NativeMobile() {}

    static byte[] utf8(String value) {
        if (value == null) return null;
        if (value.indexOf('\0') >= 0) throw new IllegalArgumentException();
        return (value + '\0').getBytes(StandardCharsets.UTF_8);
    }

    static native long create(byte[] profileDir, byte[] saved);
    static native boolean send(long handle, byte[] command);
    static native byte[] next(long handle, int timeoutMs);
    static native void close(long handle);
}
