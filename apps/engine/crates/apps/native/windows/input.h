// Mouse and keyboard for windows of the app.
//
// Messages go to its windows only. The machine's own mouse and keyboard are not
// touched, and the app does not have to be in front: whoever sits at the machine
// may be doing something else in another window.
#pragma once
#include "scene.h"
#include <set>
#include <sstream>

namespace host {
class Input {
    HANDLE job_;
    HWND mouse_ = nullptr, clicked_ = nullptr, typed_ = nullptr;
    POINT last_{};
    DWORD joined_ = 0;
    std::set<UINT> keys_;
    std::set<unsigned> buttons_;
    struct { HWND window = nullptr; unsigned button = 0, count = 0; POINT place{}; ULONGLONG time = 0; } click_;

    bool usable(HWND window) const;
    HWND target() const;
    bool key(HWND window, UINT key, bool down);
    void hold(HWND window, UINT key, bool down);
    bool held(UINT key) const;
    WPARAM state() const;
public:
    explicit Input(HANDLE job) : job_(job) {}
    ~Input() { release(); }
    /// `words` is what follows the number of the picture in an order. If that
    /// picture is `stale`, only letting go of something still makes sense.
    bool apply(const std::string& kind, std::istringstream& words, const Scene& scene, bool stale);
    void release();
};
}
