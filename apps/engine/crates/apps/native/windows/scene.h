// The windows of the app as one picture.
#pragma once
#include "platform.h"
#include <d2d1_1.h>
#include <d3d11.h>
#include <map>
#include <memory>
#include <optional>

namespace host {
struct Seen {
    HWND window;
    RECT bounds;
    HWND root;
    DWORD process;
    bool titled, topmost, hint;
};
/// What of the app is on the screen, front to back.
std::vector<Seen> windows(HANDLE job);

class Capture;

/// The front window of the app with its dialogs, menus and lists. They are
/// windows of their own to Windows, but one thing to whoever looks at it.
class Scene {
    HANDLE job_;
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> gpu_;
    ComPtr<ID2D1DeviceContext> paint_;
    ComPtr<ID3D11Texture2D> canvas_, readable_;
    Handle news_;
    std::map<HWND, std::unique_ptr<Capture>> captures_;
    std::vector<Seen> shown_;
    RECT area_{};
    SIZE size_{};
    int axis_, pixels_;
    void resize();
public:
    /// No side longer than `axis`, and no more than `pixels` in all.
    Scene(HANDLE job, int axis, int pixels);
    ~Scene();
    /// Set when a window has painted.
    HANDLE news() const { return news_.get(); }
    /// Look which windows there are. True if the picture has other windows or
    /// another size now.
    bool look();
    /// Whether there is a window, and each has painted at least once.
    bool ready() const;
    bool empty() const { return shown_.empty(); }
    /// Take over what was painted since. False if nothing was.
    bool refresh();
    /// Compose it as BGRA rows of `size().cx * 4` bytes.
    void draw(std::vector<BYTE>& pixels);
    SIZE size() const { return size_; }
    const std::vector<Seen>& shown() const { return shown_; }
    /// From the picture to the screen.
    POINT place(int x, int y) const;
};
std::vector<BYTE> png(const std::vector<BYTE>& pixels, SIZE size);
}
