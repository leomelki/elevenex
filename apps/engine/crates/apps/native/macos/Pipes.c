// `src/wire.rs` is the other end. Pictures and receipts already have the form it
// expects. Added here are its messages, and the end of its input, which means
// that everything has to stop.
//
//   engine ─ stdin ──► orders ─┬─ "GO" and the end ──► the supervisor's stdin
//                              └─ the rest ──────────► display
//   engine ◄ stdout ── pictures, messages ◄── display, events of the supervisor
//   engine ◄ stderr ── what the app prints
#include "Pipes.h"
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

enum { EVENTS = 3, DISPLAY = 4, HEADER = 9, MESSAGE = 128, LARGEST = 4000000 };

/// Of the supervisor: called with the exit code once nothing of the app is left.
extern void (*supervisorEnding)(int code);

static int orders, pictures, gate, display, events;
static pthread_mutex_t turn = PTHREAD_MUTEX_INITIALIZER;

static int writeAll(int descriptor, const void *data, size_t left) {
    for (const char *from = data; left;) {
        ssize_t written = write(descriptor, from, left);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return 0;
        from += written;
        left -= (size_t)written;
    }
    return 1;
}
static int readAll(int descriptor, void *data, size_t left) {
    for (char *to = data; left;) {
        ssize_t count = read(descriptor, to, left);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return 0;
        to += count;
        left -= (size_t)count;
    }
    return 1;
}
/// Whole packets only: pictures come from another thread.
static void tell(const char *words) {
    const uint32_t size = (uint32_t)strlen(words);
    const uint8_t header[HEADER] = {size >> 24, size >> 16, size >> 8, size, 0, 0, 0, 0, MESSAGE};
    pthread_mutex_lock(&turn);
    if (writeAll(pictures, header, sizeof header)) writeAll(pictures, words, size);
    pthread_mutex_unlock(&turn);
}

static void *passOrders(void *unused) {
    (void)unused;
    char go[3], chunk[4096];
    if (readAll(orders, go, sizeof go) && writeAll(gate, go, sizeof go)) {
        ssize_t count;
        while ((count = read(orders, chunk, sizeof chunk)) > 0 || (count < 0 && errno == EINTR))
            // Nobody shows the app yet, or any more. It can still be stopped.
            if (count > 0) writeAll(display, chunk, (size_t)count);
    }
    close(gate);
    return NULL;
}
static void *passPictures(void *unused) {
    (void)unused;
    uint8_t *packet = malloc(HEADER + LARGEST);
    while (packet && readAll(display, packet, HEADER)) {
        const size_t size = (size_t)packet[0] << 24 | (size_t)packet[1] << 16 | (size_t)packet[2] << 8 | packet[3];
        if (size > LARGEST || !readAll(display, packet + HEADER, size)) break;
        pthread_mutex_lock(&turn);
        writeAll(pictures, packet, HEADER + size);
        pthread_mutex_unlock(&turn);
    }
    free(packet);
    return NULL;
}
static void *passEvents(void *unused) {
    (void)unused;
    char event;
    // It says one thing: that the app runs.
    if (readAll(events, &event, 1)) tell("started");
    close(events);
    return NULL;
}
static void ending(int code) {
    char words[32];
    snprintf(words, sizeof words, "exited %d", code);
    tell(words);
}

/// Keep `from` where the app does not inherit it, and out of the way of the numbers below.
static int own(int from) {
    const int copy = fcntl(from, F_DUPFD_CLOEXEC, 10);
    if (from > STDERR_FILENO) close(from);
    return copy;
}
int connectPipes(void) {
    int starting[2], saying[2], showing[2];
    signal(SIGPIPE, SIG_IGN);
    orders = own(STDIN_FILENO);
    pictures = own(STDOUT_FILENO);
    if (pipe(starting) || pipe(saying) || socketpair(AF_UNIX, SOCK_STREAM, 0, showing)) return -1;
    const int input = own(starting[0]), said = own(saying[1]), shown = own(showing[0]);
    gate = own(starting[1]);
    events = own(saying[0]);
    display = own(showing[1]);
    if (orders < 0 || pictures < 0 || gate < 0 || events < 0 || display < 0
        || dup2(input, STDIN_FILENO) < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0
        || dup2(said, EVENTS) < 0 || dup2(shown, DISPLAY) < 0) return -1;
    close(input);
    close(said);
    close(shown);
    supervisorEnding = ending;
    pthread_t thread;
    void *(*const work[])(void *) = {passOrders, passPictures, passEvents};
    for (size_t i = 0; i < sizeof work / sizeof *work; i++) {
        if (pthread_create(&thread, NULL, work[i], NULL)) return -1;
        pthread_detach(thread);
    }
    return DISPLAY;
}
int reportFailure(int code) {
    if (code) tell(code == 25 ? "problem macos-desktop-connection" : "failed The program could not be started. Its output may say why.");
    return code;
}
