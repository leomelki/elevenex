#include "include/MobileFixture.h"
#include "../../Elevenex/CMobile/elevenex_mobile.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

static atomic_int frees, stores, closes, failures, cursor;
int fixture_frees(void) { return frees; }
int fixture_stores(void) { return stores; }
int fixture_closes(void) { return closes; }
int fixture_failures(void) { return failures; }

uint64_t ex_mobile_create(const char *profile, const char *saved) {
    if (!profile || !*profile || !saved || strcmp(saved, "opaque-start") != 0) return 0;
    frees = 0;
    stores = 0;
    closes = 0;
    failures = 0;
    cursor = 0;
    return UINT64_MAX;
}

int32_t ex_mobile_send(uint64_t handle, const char *command) {
    if (handle != UINT64_MAX || !command) return 0;
    if (strstr(command, "\"type\":\"stored\"")) {
        int index = stores++;
        if ((index == 0 && strstr(command, "\"id\":71") && strstr(command, "\"ok\":true")) ||
            (index == 1 && strstr(command, "\"id\":72") && strstr(command, "\"ok\":true")) ||
            (index == 2 && strstr(command, "\"id\":73") && strstr(command, "\"ok\":false"))) return 1;
        failures++;
        return 0;
    }
    return strstr(command, "\"type\":\"refresh\"") != NULL;
}

char *ex_mobile_next(uint64_t handle, uint32_t timeout_ms) {
    if (handle != UINT64_MAX || !timeout_ms) return NULL;
    const char *event;
    switch (cursor++) {
        case 0: return NULL; // A timeout must not stop the reader.
        case 1: event = "{\"type\":\"store\",\"id\":71,\"value\":\"opaque-next\"}"; break;
        case 2: event = "{\"type\":\"store\",\"id\":72,\"value\":null}"; break;
        case 3: event = "{\"type\":\"state\",\"phase\":\"signed-out\",\"devices\":[]}"; break;
        case 4: {
            // A full 192 KiB chunk exceeds the vault limit once framed.
            static const char header[] = "{\"type\":\"export\",\"event\":\"chunk\","
                "\"claimId\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\","
                "\"offset\":0,\"total\":196608,\"base64\":\"";
            size_t length = 256 * 1024;
            char *chunk = malloc(sizeof(header) - 1 + length + 3);
            if (!chunk) return NULL;
            memcpy(chunk, header, sizeof(header) - 1);
            memset(chunk + sizeof(header) - 1, 'A', length);
            strcpy(chunk + sizeof(header) - 1 + length, "\"}");
            return chunk;
        }
        case 5: event = "{\"type\":\"store\",\"id\":73,\"value\":\"refused\"}"; break;
        default: failures++; return NULL;
    }
    char *result = malloc(strlen(event) + 1);
    if (result) strcpy(result, event);
    return result;
}

void ex_mobile_free(char *event) {
    if (event) frees++;
    free(event);
}

void ex_mobile_close(uint64_t handle) {
    if (handle != UINT64_MAX) failures++;
    closes++;
}

#ifdef FIXTURE_CHECK
#include <assert.h>

int main(void) {
    assert(!ex_mobile_create("/tmp/offline", NULL));
    uint64_t id = ex_mobile_create("/tmp/offline", "opaque-start");
    assert(id && !ex_mobile_next(id, 1));
    const char *replies[] = {
        "{\"type\":\"stored\",\"id\":71,\"ok\":true}",
        "{\"type\":\"stored\",\"id\":72,\"ok\":true}",
        "{\"type\":\"refresh\"}",
        "{\"type\":\"stored\",\"id\":73,\"ok\":false}",
    };
    for (int i = 0; i < 4; i++) {
        if (i == 3) {
            char *chunk = ex_mobile_next(id, 1);
            assert(chunk && strlen(chunk) > 256 * 1024 && strstr(chunk, "\"chunk\""));
            ex_mobile_free(chunk);
        }
        char *event = ex_mobile_next(id, 1);
        assert(event && strstr(event, i == 2 ? "\"state\"" : "\"store\""));
        ex_mobile_free(event);
        assert(ex_mobile_send(id, replies[i]) == 1);
    }
    assert(!ex_mobile_send(id, "{\"type\":\"sign-out\"}"));
    ex_mobile_close(id);
    assert(fixture_closes() == 1 && fixture_stores() == 3 && fixture_frees() == 5 && !fixture_failures());
    return 0;
}
#endif
