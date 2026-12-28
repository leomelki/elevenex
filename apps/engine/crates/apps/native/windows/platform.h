// What every part of the Windows helper needs.
#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wrl/client.h>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <vector>

namespace host {
using Microsoft::WRL::ComPtr;

class Handle {
    HANDLE value_;
public:
    explicit Handle(HANDLE value = nullptr) : value_(value == INVALID_HANDLE_VALUE ? nullptr : value) {}
    ~Handle() { if (value_) CloseHandle(value_); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE get() const { return value_; }
    explicit operator bool() const { return value_ != nullptr; }
};

inline void require(bool fine, const char* message) {
    if (!fine) throw std::runtime_error(message);
}
inline void check(HRESULT result, const char* message) {
    if (FAILED(result)) {
        char code[16];
        snprintf(code, sizeof code, " (%08lx)", static_cast<unsigned long>(result));
        throw std::runtime_error(message + std::string(code));
    }
}

/// Whether this process can show windows now: somebody is signed in to its
/// session, and neither the lock screen nor a password prompt covers it.
bool interactive();
/// Whether the process that owns the window is in the job.
bool owns(HANDLE job, HWND window);
}
