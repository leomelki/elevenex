// What the engine and this program say to each other. `src/wire.rs` is the other end.
//
// To the engine, on standard output: u32 size | u16 width | u16 height | u8 flag | bytes,
// numbers big-endian. Without bytes it is the receipt for an order: its id instead of
// width and height, and how it went as the flag.
//
// From the engine, on standard input: lines of words, `<id> <order> ...`. The end of the
// input means that the engine is gone or wants everything stopped.
#pragma once
#include "platform.h"

namespace host::wire {
enum Flag : uint8_t {
    Key = 1,       // can be shown without the ones before it
    Fresh = 2,     // the first one of other windows or another size
    Still = 4,     // a PNG that was asked for; its id instead of width and height
    Message = 128, // words for the engine
};
enum Result : uint8_t { Unavailable = 0, Accepted = 1 };

void picture(uint16_t width, uint16_t height, uint8_t flags, const std::vector<BYTE>& bytes);
void still(uint32_t id, const std::vector<BYTE>& png);
void receipt(uint32_t id, Result result);
void tell(const std::string& words);
}
