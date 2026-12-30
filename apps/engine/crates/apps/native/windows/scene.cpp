#include "scene.h"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <dwmapi.h>
#include <dxgi.h>
#include <inspectable.h>
#include <roapi.h>
#include <wincodec.h>
#include <winstring.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

namespace host {
namespace graphics = ABI::Windows::Graphics;
namespace capture = graphics::Capture;
using graphics::DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized;
using graphics::DirectX::Direct3D11::IDirect3DDevice;
using Access = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
using Arrived = ABI::Windows::Foundation::ITypedEventHandler<capture::Direct3D11CaptureFramePool*, IInspectable*>;

static constexpr int BUFFERS = 2;

struct Looking { HANDLE job; std::map<DWORD, bool> owned; std::vector<Seen> found; };

static BOOL CALLBACK collect(HWND window, LPARAM data) {
    auto& looking = *reinterpret_cast<Looking*>(data);
    if (!IsWindowVisible(window) || IsIconic(window)) return TRUE;
    DWORD process = 0;
    GetWindowThreadProcessId(window, &process);
    auto known = looking.owned.find(process);
    if (known == looking.owned.end()) known = looking.owned.emplace(process, owns(looking.job, window)).first;
    if (!known->second) return TRUE;
    DWORD cloaked = 0;
    RECT bounds{};
    if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof cloaked)) && cloaked) return TRUE;
    if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof bounds))) return TRUE;
    if (bounds.right - bounds.left < 2 || bounds.bottom - bounds.top < 2) return TRUE;
    const auto style = GetWindowLongW(window, GWL_STYLE), more = GetWindowLongW(window, GWL_EXSTYLE);
    wchar_t name[32]{};
    GetClassNameW(window, name, 32);
    const HWND root = GetAncestor(window, GA_ROOTOWNER);
    looking.found.push_back({window, bounds, root ? root : window, process, (style & WS_CAPTION) == WS_CAPTION,
        (more & WS_EX_TOPMOST) != 0, (more & WS_EX_TRANSPARENT) != 0 || !_wcsicmp(name, L"tooltips_class32")});
    return looking.found.size() < 64;
}
std::vector<Seen> windows(HANDLE job) {
    Looking looking{job, {}, {}};
    EnumWindows(collect, reinterpret_cast<LPARAM>(&looking));
    return std::move(looking.found);
}

/// One window, by Windows Graphics Capture.
class Capture {
    ComPtr<capture::IDirect3D11CaptureFramePool> pool_;
    ComPtr<capture::IGraphicsCaptureSession> session_;
    ComPtr<capture::IDirect3D11CaptureFrame> frame_;
    ComPtr<IDirect3DDevice> device_;
    EventRegistrationToken token_{};
    graphics::SizeInt32 room_{};
    bool outgrown_ = false;

    /// Windows calls it on a thread of its own.
    class Bell final : public Arrived, public IAgileObject {
        std::atomic<ULONG> uses_{1};
        HANDLE bell_;
    public:
        explicit Bell(HANDLE bell) : bell_(bell) {}
        STDMETHODIMP QueryInterface(REFIID id, void** as) override {
            if (id == __uuidof(IUnknown) || id == __uuidof(Arrived)) *as = static_cast<Arrived*>(this);
            else if (id == __uuidof(IAgileObject)) *as = static_cast<IAgileObject*>(this);
            else { *as = nullptr; return E_NOINTERFACE; }
            AddRef();
            return S_OK;
        }
        STDMETHODIMP_(ULONG) AddRef() override { return ++uses_; }
        STDMETHODIMP_(ULONG) Release() override { const auto left = --uses_; if (!left) delete this; return left; }
        STDMETHODIMP Invoke(capture::IDirect3D11CaptureFramePool*, IInspectable*) override { SetEvent(bell_); return S_OK; }
    };
    template <class T> static void end(ComPtr<T>& what) {
        ComPtr<ABI::Windows::Foundation::IClosable> closable;
        if (what && SUCCEEDED(what.As(&closable))) closable->Close();
        what.Reset();
    }
public:
    Capture(HWND window, ID3D11Device* gpu, HANDLE bell) {
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IInspectable> wrapped;
        check(gpu->QueryInterface(IID_PPV_ARGS(&dxgi)), "The graphics device cannot capture windows.");
        check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &wrapped), "The graphics device cannot capture windows.");
        check(wrapped.As(&device_), "The graphics device cannot capture windows.");
        const auto factory = [](const wchar_t* name, REFIID id, void** made) {
            HSTRING text = nullptr;
            check(WindowsCreateString(name, UINT32(wcslen(name)), &text), "Windows cannot capture windows.");
            const auto result = RoGetActivationFactory(text, id, made);
            WindowsDeleteString(text);
            check(result, "This version of Windows cannot capture windows.");
        };
        ComPtr<IGraphicsCaptureItemInterop> items;
        ComPtr<capture::IGraphicsCaptureItem> item;
        factory(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem, IID_PPV_ARGS(&items));
        check(items->CreateForWindow(window, IID_PPV_ARGS(&item)), "Windows cannot capture this window.");
        check(item->get_Size(&room_), "Windows cannot capture this window.");
        room_ = {std::max(room_.Width, 1), std::max(room_.Height, 1)};
        // A window that can be resized gets room for as large as it is likely to
        // get. Windows promises no new picture when the room is made larger later,
        // and one that stands still would stay cut off.
        MONITORINFO screen{};
        screen.cbSize = sizeof screen;
        if (GetWindowLongW(window, GWL_STYLE) & WS_CAPTION && GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &screen))
            room_ = {std::max(room_.Width, INT32(screen.rcMonitor.right - screen.rcMonitor.left)),
                     std::max(room_.Height, INT32(screen.rcMonitor.bottom - screen.rcMonitor.top))};
        ComPtr<capture::IDirect3D11CaptureFramePoolStatics2> pools;
        factory(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool, IID_PPV_ARGS(&pools));
        check(pools->CreateFreeThreaded(device_.Get(), DirectXPixelFormat_B8G8R8A8UIntNormalized, BUFFERS, room_, &pool_),
            "Windows cannot capture this window.");
        ComPtr<Bell> bells;
        bells.Attach(new Bell(bell));
        check(pool_->add_FrameArrived(bells.Get(), &token_), "Windows cannot capture this window.");
        check(pool_->CreateCaptureSession(item.Get(), &session_), "Windows cannot capture this window.");
        // Whoever looks has a pointer of their own, and the border would be
        // around the window on this machine's screen. Older versions have neither.
        ComPtr<capture::IGraphicsCaptureSession2> pointer;
        if (SUCCEEDED(session_.As(&pointer))) pointer->put_IsCursorCaptureEnabled(false);
        ComPtr<capture::IGraphicsCaptureSession3> border;
        if (SUCCEEDED(session_.As(&border))) border->put_IsBorderRequired(false);
        check(session_->StartCapture(), "Windows cannot capture this window.");
    }
    ~Capture() {
        if (pool_) pool_->remove_FrameArrived(token_);
        end(session_);
        end(frame_);
        end(pool_);
    }
    /// Take the newest picture, if there is one.
    bool refresh() {
        bool news = false;
        for (;;) {
            ComPtr<capture::IDirect3D11CaptureFrame> next;
            if (FAILED(pool_->TryGetNextFrame(&next)) || !next) break;
            end(frame_);
            frame_ = next;
            news = true;
        }
        graphics::SizeInt32 size{};
        if (news && SUCCEEDED(frame_->get_ContentSize(&size)) && (size.Width > room_.Width || size.Height > room_.Height)) outgrown_ = true;
        return news;
    }
    /// It is cut off. Only a new one shows all of it.
    bool outgrown() const { return outgrown_; }
    ComPtr<IDXGISurface> surface() const {
        ComPtr<graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
        ComPtr<Access> access;
        ComPtr<IDXGISurface> texture;
        if (frame_ && SUCCEEDED(frame_->get_Surface(&surface)) && SUCCEEDED(surface.As(&access)))
            access->GetInterface(IID_PPV_ARGS(&texture));
        return texture;
    }
    bool painted() const { return frame_ != nullptr; }
};

Scene::Scene(HANDLE job, int axis, int pixels)
    : job_(job), news_(CreateEventW(nullptr, FALSE, FALSE, nullptr)), axis_(axis), pixels_(pixels) {
    const UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &gpu_)))
        check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags, nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &gpu_),
            "Windows has no usable graphics device.");
    ComPtr<ID2D1Factory1> factory;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<ID2D1Device> device;
    const char* failed = "Windows cannot draw the picture.";
    check(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory1), nullptr, &factory), failed);
    check(device_.As(&dxgi), failed);
    check(factory->CreateDevice(dxgi.Get(), &device), failed);
    check(device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &paint_), failed);
}
Scene::~Scene() = default;

bool Scene::look() {
    auto found = windows(job_);
    // The app's front window. Small helpers that float above everything are
    // only that if there is nothing else.
    const Seen* front = nullptr;
    for (const auto& seen : found) if (!seen.hint && seen.titled && !seen.topmost) { front = &seen; break; }
    if (!front) for (const auto& seen : found) if (!seen.hint) { front = &seen; break; }
    std::vector<Seen> next;
    if (front) {
        const HWND root = front->root;
        const DWORD process = front->process;
        bool above = true;
        for (const auto& seen : found) {
            // Menus and drop-down lists often do not say to whom they belong.
            if (seen.root == root || (above && seen.process == process && !seen.titled)) next.push_back(seen);
            if (seen.window == root) above = false;
        }
    }
    RECT area{LONG_MAX, LONG_MAX, LONG_MIN, LONG_MIN};
    for (const auto& seen : next) if (!seen.hint) {
        area.left = std::min(area.left, seen.bounds.left);
        area.top = std::min(area.top, seen.bounds.top);
        area.right = std::max(area.right, seen.bounds.right);
        area.bottom = std::max(area.bottom, seen.bounds.bottom);
    }
    const auto same = [&] {
        if (next.size() != shown_.size()) return false;
        for (size_t i = 0; i < next.size(); ++i)
            if (next[i].window != shown_[i].window || !EqualRect(&next[i].bounds, &shown_[i].bounds)) return false;
        return true;
    };
    if (same()) return false;
    // Moving all of it together changes where input goes, not the picture.
    const bool resized = area.right - area.left != area_.right - area_.left || area.bottom - area.top != area_.bottom - area_.top;
    bool others = resized || next.size() != shown_.size();
    for (size_t i = 0; !others && i < next.size(); ++i) others = next[i].window != shown_[i].window;
    std::map<HWND, std::unique_ptr<Capture>> captures;
    for (const auto& seen : next) {
        auto old = captures_.find(seen.window);
        if (old != captures_.end()) { captures.emplace(seen.window, std::move(old->second)); continue; }
        // One that is gone by now is missing in the next look.
        try { captures.emplace(seen.window, std::make_unique<Capture>(seen.window, device_.Get(), news_.get())); }
        catch (const std::runtime_error&) { if (seen.window == front->window) throw; }
    }
    captures_ = std::move(captures);
    shown_ = std::move(next);
    area_ = area;
    if (resized) resize();
    SetEvent(news_.get());
    return others;
}

void Scene::resize() {
    canvas_.Reset();
    readable_.Reset();
    const double width = area_.right - area_.left, height = area_.bottom - area_.top;
    if (shown_.empty() || width < 1 || height < 1) { size_ = {}; return; }
    const double scale = std::min({1.0, axis_ / width, axis_ / height, std::sqrt(pixels_ / (width * height))});
    // The encoder needs even sizes, and the decoder at least a few blocks.
    const auto even = [&](double side) { return std::max(16L, 2 * LONG(std::floor(side * scale / 2 + 0.01))); };
    size_ = {even(width), even(height)};
    D3D11_TEXTURE2D_DESC look{};
    look.Width = UINT(size_.cx); look.Height = UINT(size_.cy);
    look.MipLevels = look.ArraySize = 1;
    look.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    look.SampleDesc.Count = 1;
    look.BindFlags = D3D11_BIND_RENDER_TARGET;
    check(device_->CreateTexture2D(&look, nullptr, &canvas_), "There is not enough graphics memory for the picture.");
    look.BindFlags = 0;
    look.Usage = D3D11_USAGE_STAGING;
    look.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check(device_->CreateTexture2D(&look, nullptr, &readable_), "There is not enough graphics memory for the picture.");
}

bool Scene::ready() const {
    if (shown_.empty() || !canvas_) return false;
    for (const auto& seen : shown_) {
        const auto found = captures_.find(seen.window);
        if (seen.window == seen.root && found != captures_.end() && !found->second->painted()) return false;
    }
    return std::any_of(captures_.begin(), captures_.end(), [](const auto& entry) { return entry.second->painted(); });
}
bool Scene::refresh() {
    bool news = false;
    for (auto& [window, one] : captures_) {
        news = one->refresh() || news;
        if (!one->outgrown()) continue;
        // One that is gone by now is missing in the next look.
        try { one = std::make_unique<Capture>(window, device_.Get(), news_.get()); } catch (const std::runtime_error&) {}
    }
    return news;
}

void Scene::draw(std::vector<BYTE>& pixels) {
    const char* failed = "Windows cannot draw the picture.";
    ComPtr<IDXGISurface> surface;
    ComPtr<ID2D1Bitmap1> target;
    check(canvas_.As(&surface), failed);
    const auto look = D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED);
    check(paint_->CreateBitmapFromDxgiSurface(surface.Get(),
        D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW, look), &target), failed);
    paint_->SetTarget(target.Get());
    paint_->BeginDraw();
    paint_->Clear(D2D1::ColorF(0.11f, 0.11f, 0.12f));
    const float across = float(size_.cx) / float(area_.right - area_.left), down = float(size_.cy) / float(area_.bottom - area_.top);
    const bool exact = size_.cx == area_.right - area_.left && size_.cy == area_.bottom - area_.top;
    for (auto seen = shown_.rbegin(); seen != shown_.rend(); ++seen) {
        const auto found = captures_.find(seen->window);
        if (found == captures_.end()) continue;
        const auto picture = found->second->surface();
        ComPtr<ID2D1Bitmap1> bitmap;
        if (!picture || FAILED(paint_->CreateBitmapFromDxgiSurface(picture.Get(), D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_NONE, look), &bitmap))) continue;
        const auto extent = bitmap->GetPixelSize();
        const float left = float(seen->bounds.left - area_.left), top = float(seen->bounds.top - area_.top);
        const float width = std::min(float(extent.width), float(seen->bounds.right - seen->bounds.left));
        const float height = std::min(float(extent.height), float(seen->bounds.bottom - seen->bounds.top));
        paint_->DrawBitmap(bitmap.Get(), D2D1::RectF(left * across, top * down, (left + width) * across, (top + height) * down), 1.0f,
            exact ? D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR : D2D1_INTERPOLATION_MODE_HIGH_QUALITY_CUBIC, D2D1::RectF(0, 0, width, height));
    }
    const auto drawn = paint_->EndDraw();
    paint_->SetTarget(nullptr);
    check(drawn, failed);
    gpu_->CopyResource(readable_.Get(), canvas_.Get());
    D3D11_MAPPED_SUBRESOURCE map{};
    check(gpu_->Map(readable_.Get(), 0, D3D11_MAP_READ, 0, &map), failed);
    const size_t row = size_t(size_.cx) * 4;
    pixels.resize(row * size_t(size_.cy));
    for (LONG y = 0; y < size_.cy; ++y)
        memcpy(pixels.data() + size_t(y) * row, static_cast<const BYTE*>(map.pData) + size_t(y) * map.RowPitch, row);
    gpu_->Unmap(readable_.Get(), 0);
}

POINT Scene::place(int x, int y) const {
    return {area_.left + MulDiv(x, area_.right - area_.left, std::max(1L, size_.cx)),
            area_.top + MulDiv(y, area_.bottom - area_.top, std::max(1L, size_.cy))};
}

std::vector<BYTE> png(const std::vector<BYTE>& pixels, SIZE size) {
    const char* failed = "The picture could not be saved.";
    ComPtr<IWICImagingFactory> factory;
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)), failed);
    check(CreateStreamOnHGlobal(nullptr, TRUE, &stream), failed);
    check(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder), failed);
    check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), failed);
    check(encoder->CreateNewFrame(&frame, nullptr), failed);
    check(frame->Initialize(nullptr), failed);
    check(frame->SetSize(UINT(size.cx), UINT(size.cy)), failed);
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    check(frame->SetPixelFormat(&format), failed);
    // Without the fourth byte: there is nothing behind a window.
    std::vector<BYTE> rows(size_t(size.cx) * size_t(size.cy) * 3);
    for (size_t i = 0, n = size_t(size.cx) * size_t(size.cy); i < n; ++i) memcpy(&rows[i * 3], &pixels[i * 4], 3);
    check(frame->WritePixels(UINT(size.cy), UINT(size.cx) * 3, UINT(rows.size()), rows.data()), failed);
    check(frame->Commit(), failed);
    check(encoder->Commit(), failed);
    HGLOBAL memory = nullptr;
    STATSTG about{};
    check(GetHGlobalFromStream(stream.Get(), &memory), failed);
    check(stream->Stat(&about, STATFLAG_NONAME), failed);
    const auto* bytes = static_cast<const BYTE*>(GlobalLock(memory));
    require(bytes != nullptr, failed);
    std::vector<BYTE> result(bytes, bytes + about.cbSize.QuadPart);
    GlobalUnlock(memory);
    return result;
}
}
