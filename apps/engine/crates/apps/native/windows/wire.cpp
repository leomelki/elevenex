#include "wire.h"
#include <mutex>

namespace host::wire {
static void send(uint32_t size, uint32_t middle, uint8_t flag, const BYTE* bytes) {
    static std::mutex turn;
    const BYTE header[9] = {BYTE(size >> 24), BYTE(size >> 16), BYTE(size >> 8), BYTE(size),
        BYTE(middle >> 24), BYTE(middle >> 16), BYTE(middle >> 8), BYTE(middle), flag};
    const std::lock_guard guard(turn);
    const auto write = [](const BYTE* from, DWORD left) {
        while (left) {
            DWORD written = 0;
            // Nobody listens any more. The job closes with this process.
            if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), from, left, &written, nullptr)) ExitProcess(1);
            from += written;
            left -= written;
        }
    };
    write(header, sizeof header);
    write(bytes, size);
}
void picture(uint16_t width, uint16_t height, uint8_t flags, const std::vector<BYTE>& bytes) {
    send(uint32_t(bytes.size()), uint32_t(width) << 16 | height, flags, bytes.data());
}
void still(uint32_t id, const std::vector<BYTE>& png) { send(uint32_t(png.size()), id, Still, png.data()); }
void receipt(uint32_t id, Result result) { if (id) send(0, id, result, nullptr); }
void tell(const std::string& words) {
    send(uint32_t(words.size()), 0, Message, reinterpret_cast<const BYTE*>(words.data()));
}
}
