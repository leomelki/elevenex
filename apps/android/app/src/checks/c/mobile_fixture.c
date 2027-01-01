// Disposable ABI test fixture only. No Gradle variant includes this file.
#include <stddef.h>
#include <stdint.h>

static int same(const char *a, const char *b) {
    if (!a || !b) return 0;
    while (*a && *a == *b) a++, b++;
    return *a == *b;
}

static const uint64_t handle = UINT64_C(0xfedcba9800000001);
static int phase;
static char response[] = "{\"type\":\"store\",\"id\":42,\"value\":\"téléphone 🔐\"}";
static char state[] = "{\"type\":\"state\",\"phase\":\"signed-out\",\"devices\":[]}";

uint64_t ex_mobile_create(const char *profile, const char *saved) {
    if (!profile || !*profile || (saved && !same(saved, "téléphone 🔐"))) return 0;
    phase = 1;
    return handle;
}

int32_t ex_mobile_send(uint64_t h, const char *json) {
    if (h != handle || !phase) return 0;
    if (phase == 2 && same(json, "{\"type\":\"stored\",\"id\":42,\"ok\":true}")) {
        phase = 3;
        return 1;
    }
    return same(json, "téléphone 🔐");
}

char *ex_mobile_next(uint64_t h, uint32_t timeout) {
    if (h != handle || timeout != 250) return NULL;
    if (phase == 1) return response;
    if (phase == 3) return state;
    return NULL;
}

void ex_mobile_free(char *event) {
    if (event == response && phase == 1) phase = 2;
    else if (event == state && phase == 3) phase = 4;
    else phase = 0;
}

void ex_mobile_close(uint64_t h) {
    if (h == handle) phase = 0;
}
