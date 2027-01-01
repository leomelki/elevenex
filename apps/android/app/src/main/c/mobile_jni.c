#include <jni.h>
#include <stddef.h>
#include <stdint.h>

extern uint64_t ex_mobile_create(const char *profile_dir, const char *saved_json);
extern int32_t ex_mobile_send(uint64_t handle, const char *command_json);
extern char *ex_mobile_next(uint64_t handle, uint32_t timeout_ms);
extern void ex_mobile_free(char *event);
extern void ex_mobile_close(uint64_t handle);

// JNI's modified UTF-8 cannot represent the ABI's supplementary characters.
// Java supplies standard UTF-8 bytes with one terminal NUL.
static jbyte *borrow(JNIEnv *env, jbyteArray input) {
    if (!input) return NULL;
    jsize n = (*env)->GetArrayLength(env, input);
    if (!n) return NULL;
    jbyte *bytes = (*env)->GetByteArrayElements(env, input, NULL);
    if (!bytes) return NULL;
    jsize i = 0;
    while (i < n && bytes[i]) ++i;
    if (i == n - 1) return bytes;
    (*env)->ReleaseByteArrayElements(env, input, bytes, JNI_ABORT);
    return NULL;
}

JNIEXPORT jlong JNICALL Java_app_elevenex_phone_NativeMobile_create(
        JNIEnv *env, jclass type, jbyteArray dir, jbyteArray saved) {
    (void)type;
    jbyte *path = borrow(env, dir);
    if (!path) return 0;
    jbyte *value = borrow(env, saved);
    uint64_t handle = 0;
    if (!saved || value) handle = ex_mobile_create((const char *)path, (const char *)value);
    if (value) (*env)->ReleaseByteArrayElements(env, saved, value, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, dir, path, JNI_ABORT);
    return (jlong)handle;
}

JNIEXPORT jboolean JNICALL Java_app_elevenex_phone_NativeMobile_send(
        JNIEnv *env, jclass type, jlong handle, jbyteArray json) {
    (void)type;
    jbyte *command = borrow(env, json);
    if (!command) return JNI_FALSE;
    int32_t queued = ex_mobile_send((uint64_t)handle, (const char *)command);
    (*env)->ReleaseByteArrayElements(env, json, command, JNI_ABORT);
    return queued == 1;
}

JNIEXPORT jbyteArray JNICALL Java_app_elevenex_phone_NativeMobile_next(
        JNIEnv *env, jclass type, jlong handle, jint timeout_ms) {
    (void)type;
    char *event = ex_mobile_next((uint64_t)handle, (uint32_t)timeout_ms);
    if (!event) return NULL;
    jsize n = 0;
    while (n <= 4194304 && event[n]) ++n;
    // Oversized events become invalid JSON, distinct from a timeout.
    if (n > 4194304) n = 0;
    jbyteArray result = (*env)->NewByteArray(env, n);
    if (result && n) (*env)->SetByteArrayRegion(env, result, 0, n, (const jbyte *)event);
    ex_mobile_free(event);
    return result;
}

JNIEXPORT void JNICALL Java_app_elevenex_phone_NativeMobile_close(
        JNIEnv *env, jclass type, jlong handle) {
    (void)env;
    (void)type;
    ex_mobile_close((uint64_t)handle);
}
