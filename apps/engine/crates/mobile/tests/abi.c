// Link against the built shared library, never the static archive.
#include <assert.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#define THREAD_RESULT DWORD WINAPI
#else
#include <pthread.h>
#include <unistd.h>
#define THREAD_RESULT void *
#endif

extern uint64_t ex_mobile_create(const char *, const char *);
extern int32_t ex_mobile_send(uint64_t, const char *);
extern char *ex_mobile_next(uint64_t, uint32_t);
extern void ex_mobile_free(char *);
extern void ex_mobile_close(uint64_t);

static THREAD_RESULT read_event(void *arg) {
    assert(ex_mobile_next(*(uint64_t *)arg, UINT32_MAX) == NULL);
    return 0;
}

int main(int argc, char **argv) {
    assert(argc == 2);
    const char *dir = argv[1];
    assert(ex_mobile_create(NULL, NULL) == 0);
    assert(ex_mobile_create(".", NULL) == 0);
    assert(ex_mobile_create(dir, "{}") == 0);
    assert(ex_mobile_create(dir, "\xff") == 0);
    uint64_t h = ex_mobile_create(dir, NULL);
    assert(h != 0);
    char *initial = ex_mobile_next(h, 3000);
    assert(initial && strstr(initial, "\"phase\":\"signed-out\""));
    ex_mobile_free(initial);
    assert(!ex_mobile_next(h, 10));
    assert(!ex_mobile_send(h, NULL));
    assert(!ex_mobile_send(h, "\xff"));
    assert(!ex_mobile_send(h, "{\"type\":\"refresh\",\"url\":\"override\"}"));
    assert(!ex_mobile_send(h, "{\"type\":\"sign-in\",\"provider\":\"other\",\"name\":\"x\"}"));
    char oversized[4098];
    memset(oversized, ' ', sizeof oversized);
    const char *refresh = "{\"type\":\"refresh\"}";
    memcpy(oversized, refresh, strlen(refresh));
    oversized[4097] = 0;
    assert(!ex_mobile_send(h, oversized));
    assert(ex_mobile_send(h, refresh));
    char *owned = ex_mobile_next(h, 3000);
    assert(owned);
#ifdef _WIN32
    HANDLE reader = CreateThread(NULL, 0, read_event, &h, 0, NULL);
    assert(reader);
    Sleep(30);
    ex_mobile_close(h);
    assert(WaitForSingleObject(reader, 3000) == WAIT_OBJECT_0);
    CloseHandle(reader);
#else
    pthread_t reader;
    assert(!pthread_create(&reader, NULL, read_event, &h));
    usleep(30000);
    ex_mobile_close(h);
    assert(!pthread_join(reader, NULL));
#endif
    assert(strstr(owned, "\"devices\":[]"));
    ex_mobile_free(owned);
    ex_mobile_free(NULL);
    ex_mobile_close(h);
    assert(!ex_mobile_send(h, refresh));
    assert(!ex_mobile_next(h, UINT32_MAX));
    uint64_t next = ex_mobile_create(dir, NULL);
    assert(next && next != h);
    ex_mobile_close(next);
    return 0;
}
