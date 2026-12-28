#include "input.h"
#include <algorithm>
#include <iterator>
#include <map>
#include <windowsx.h>

namespace host {
/// Names of keys by their place, as browsers call them.
static UINT key_named(const std::string& code, const std::string& typed) {
    static const std::map<std::string, UINT> names = {
        {"Backspace", VK_BACK}, {"Tab", VK_TAB}, {"Enter", VK_RETURN}, {"NumpadEnter", VK_RETURN}, {"Pause", VK_PAUSE},
        {"CapsLock", VK_CAPITAL}, {"Escape", VK_ESCAPE}, {"Space", VK_SPACE}, {"PageUp", VK_PRIOR}, {"PageDown", VK_NEXT},
        {"End", VK_END}, {"Home", VK_HOME}, {"ArrowLeft", VK_LEFT}, {"ArrowUp", VK_UP}, {"ArrowRight", VK_RIGHT},
        {"ArrowDown", VK_DOWN}, {"Insert", VK_INSERT}, {"Delete", VK_DELETE}, {"ContextMenu", VK_APPS},
        {"NumpadMultiply", VK_MULTIPLY}, {"NumpadAdd", VK_ADD}, {"NumpadSubtract", VK_SUBTRACT}, {"NumpadDecimal", VK_DECIMAL},
        {"NumpadDivide", VK_DIVIDE}, {"NumLock", VK_NUMLOCK}, {"ScrollLock", VK_SCROLL}, {"ShiftLeft", VK_LSHIFT},
        {"ShiftRight", VK_RSHIFT}, {"ControlLeft", VK_LCONTROL}, {"ControlRight", VK_RCONTROL}, {"AltLeft", VK_LMENU},
        {"AltRight", VK_RMENU}, {"Semicolon", VK_OEM_1}, {"Equal", VK_OEM_PLUS}, {"Comma", VK_OEM_COMMA}, {"Minus", VK_OEM_MINUS},
        {"Period", VK_OEM_PERIOD}, {"Slash", VK_OEM_2}, {"Backquote", VK_OEM_3}, {"BracketLeft", VK_OEM_4}, {"Backslash", VK_OEM_5},
        {"BracketRight", VK_OEM_6}, {"Quote", VK_OEM_7}, {"IntlBackslash", VK_OEM_102}};
    // Shortcuts go by the letter on the key, which on a French keyboard is not
    // where it is on an American one.
    if (typed.size() == 1 && isalnum(static_cast<unsigned char>(typed[0]))) return UINT(toupper(typed[0]));
    if (code.size() == 4 && !code.compare(0, 3, "Key") && isupper(static_cast<unsigned char>(code[3]))) return UINT(code[3]);
    if (code.size() == 6 && !code.compare(0, 5, "Digit") && isdigit(static_cast<unsigned char>(code[5]))) return UINT(code[5]);
    if (code.size() == 7 && !code.compare(0, 6, "Numpad") && isdigit(static_cast<unsigned char>(code[6]))) return VK_NUMPAD0 + UINT(code[6] - '0');
    if (code.size() > 1 && code.size() < 4 && code[0] == 'F' && std::all_of(code.begin() + 1, code.end(), isdigit)) {
        const int number = std::stoi(code.substr(1));
        return number >= 1 && number <= 24 ? VK_F1 + UINT(number) - 1 : 0;
    }
    const auto found = names.find(code);
    return found == names.end() ? 0 : found->second;
}
/// The key for both sides, where there are two.
static UINT either(UINT key) {
    switch (key) {
        case VK_LSHIFT: case VK_RSHIFT: return VK_SHIFT;
        case VK_LCONTROL: case VK_RCONTROL: return VK_CONTROL;
        case VK_LMENU: case VK_RMENU: return VK_MENU;
        default: return 0;
    }
}

bool Input::usable(HWND window) const { return window && IsWindow(window) && owns(job_, window); }
bool Input::held(UINT key) const {
    return std::any_of(keys_.begin(), keys_.end(), [&](UINT one) { return either(one) == key; });
}

/// Where typing goes: what has the focus in the thread of the last click. A
/// window that never was in front may have none, then it is what was clicked.
HWND Input::target() const {
    GUITHREADINFO info{};
    info.cbSize = sizeof info;
    if (!usable(clicked_)) return nullptr;
    if (GetGUIThreadInfo(GetWindowThreadProcessId(clicked_, nullptr), &info)) {
        if (info.flags & (GUI_INMENUMODE | GUI_POPUPMENUMODE) && usable(info.hwndMenuOwner)) return info.hwndMenuOwner;
        if (usable(info.hwndFocus)) return info.hwndFocus;
    }
    return clicked_;
}

/// Programs ask Windows which modifiers are held, and messages alone do not
/// change that. Threads that are attached to each other share the answer, so
/// ours stays attached for as long as one is held.
void Input::hold(HWND window, UINT key, bool down) {
    const DWORD own = GetCurrentThreadId();
    if (down && !joined_) {
        const DWORD other = GetWindowThreadProcessId(window, nullptr);
        MSG message;
        PeekMessageW(&message, nullptr, 0, 0, PM_NOREMOVE);
        // One that hangs would hang us as well.
        if (!IsHungAppWindow(window) && AttachThreadInput(own, other, TRUE)) joined_ = other;
    }
    if (!joined_) return;
    // Let it finish with what was pressed while the modifier was held.
    if (!down) Sleep(30);
    BYTE keys[256];
    if (GetKeyboardState(keys)) {
        keys[key] = keys[either(key)] = down ? 0x80 : 0;
        SetKeyboardState(keys);
    }
    const bool more = std::any_of(keys_.begin(), keys_.end(), [&](UINT one) { return one != key && either(one); });
    if (!down && !more) AttachThreadInput(own, std::exchange(joined_, 0), FALSE);
}

bool Input::key(HWND window, UINT key, bool down) {
    if (!usable(window)) return false;
    // Windows itself names the twins on the number pad for some of these.
    static const std::set<UINT> apart = {VK_INSERT, VK_DELETE, VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN,
        VK_DIVIDE, VK_NUMLOCK, VK_RCONTROL, VK_RMENU, VK_APPS};
    const UINT scan = MapVirtualKeyW(key, MAPVK_VK_TO_VSC_EX), general = either(key);
    LPARAM about = 1 | LPARAM(scan & 255) << 16;
    if (scan & 0xff00 || apart.count(key)) about |= 1 << 24;
    if (!down) about |= LPARAM(3u << 30);
    if (general && down) hold(window, key, true);
    const bool alt = (held(VK_MENU) || general == VK_MENU) && !held(VK_CONTROL);
    if (alt && (down || general != VK_MENU)) about |= 1 << 29;
    const UINT message = down ? (alt ? WM_SYSKEYDOWN : WM_KEYDOWN) : (alt && general != VK_MENU ? WM_SYSKEYUP : WM_KEYUP);
    const bool sent = PostMessageW(window, message, general ? general : key, about);
    if (general && !down) hold(window, key, false);
    return sent;
}

WPARAM Input::state() const {
    WPARAM result = 0;
    if (buttons_.count(0)) result |= MK_LBUTTON;
    if (buttons_.count(1)) result |= MK_MBUTTON;
    if (buttons_.count(2)) result |= MK_RBUTTON;
    if (held(VK_SHIFT)) result |= MK_SHIFT;
    if (held(VK_CONTROL)) result |= MK_CONTROL;
    return result;
}

static constexpr UINT BUTTONS[3][3] = {{WM_LBUTTONUP, WM_LBUTTONDOWN, WM_LBUTTONDBLCLK},
    {WM_MBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONDBLCLK}, {WM_RBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONDBLCLK}};

void Input::release() {
    while (!keys_.empty()) {
        const UINT one = *keys_.begin();
        key(typed_, one, false);
        keys_.erase(one);
    }
    if (joined_) AttachThreadInput(GetCurrentThreadId(), std::exchange(joined_, 0), FALSE);
    for (const auto button : std::exchange(buttons_, {})) if (usable(mouse_)) PostMessageW(mouse_, BUTTONS[button][0], 0, 0);
    mouse_ = typed_ = nullptr;
}

/// Windows shows a program that knows nothing of sharp screens a smaller one and
/// enlarges its picture. Places in a message are in the program's measure.
class AsWindow {
    DPI_AWARENESS_CONTEXT before_;
public:
    AsWindow(HWND window, POINT& place) : before_(SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(window))) {
        PhysicalToLogicalPointForPerMonitorDPI(window, &place);
    }
    ~AsWindow() { if (before_) SetThreadDpiAwarenessContext(before_); }
    AsWindow(const AsWindow&) = delete;
    AsWindow& operator=(const AsWindow&) = delete;
};

bool Input::apply(const std::string& kind, std::istringstream& words, const Scene& scene, bool stale) {
    if (!interactive() || scene.empty() || (stale && kind != "up" && kind != "key")) return false;
    const auto& shown = scene.shown();
    // Before the first click, typing goes to the front window.
    if (!usable(clicked_) || std::none_of(shown.begin(), shown.end(), [&](const Seen& seen) {
            return GetAncestor(clicked_, GA_ROOT) == seen.window; })) clicked_ = shown.front().window;
    if (kind == "key") {
        std::string code, typed;
        int down = 0;
        words >> code >> down >> typed;
        const UINT key = key_named(code, typed);
        if (!key || (stale && down)) return false;
        if (keys_.empty()) typed_ = target();
        if (!this->key(typed_, key, down != 0)) return false;
        if (down) keys_.insert(key); else keys_.erase(key);
        return true;
    }
    if (kind == "text") {
        std::string units;
        words >> units;
        const HWND window = target();
        for (size_t i = 0; i + 4 <= units.size(); i += 4)
            if (!usable(window) || !PostMessageW(window, WM_CHAR, WPARAM(std::stoul(units.substr(i, 4), nullptr, 16)), 1)) return false;
        return true;
    }
    int x = 0, y = 0;
    words >> x >> y;
    // A press often opens something. The release still belongs to its place.
    if (stale && buttons_.empty()) return false;
    if (!stale) last_ = scene.place(x, y);
    POINT screen = last_;
    HWND hit = nullptr;
    for (const auto& seen : shown) if (!seen.hint && PtInRect(&seen.bounds, screen)) { hit = seen.window; break; }
    if (!hit) return false;
    const AsWindow view(buttons_.empty() ? hit : mouse_, screen);
    for (int depth = 0; depth < 32; ++depth) {
        POINT inside = screen;
        ScreenToClient(hit, &inside);
        const HWND child = ChildWindowFromPointEx(hit, inside, CWP_SKIPDISABLED | CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
        if (!child || child == hit) break;
        hit = child;
    }
    // Whoever got the button also gets what follows, wherever the mouse goes.
    if (buttons_.empty()) mouse_ = hit;
    if (!usable(mouse_) || !IsWindowEnabled(GetAncestor(mouse_, GA_ROOT))) return false;
    POINT inside = screen;
    ScreenToClient(mouse_, &inside);
    const LPARAM place = MAKELPARAM(inside.x, inside.y);
    if (kind == "move") return PostMessageW(mouse_, WM_MOUSEMOVE, state(), place);
    if (kind == "wheel") {
        int right = 0, down = 0;
        words >> right >> down;
        const LPARAM at = MAKELPARAM(screen.x, screen.y);
        return (!right || PostMessageW(mouse_, WM_MOUSEHWHEEL, MAKEWPARAM(state(), right), at))
            && (!down || PostMessageW(mouse_, WM_MOUSEWHEEL, MAKEWPARAM(state(), -down), at));
    }
    unsigned button = 0;
    words >> button;
    if (button > 2) return false;
    if (kind == "up") {
        buttons_.erase(button);
        // Programs react to the title bar and its buttons on release.
        return PostMessageW(mouse_, BUTTONS[button][0], state(), place);
    }
    if (kind != "down") return false;
    const HWND top = GetAncestor(mouse_, GA_ROOT);
    // A child that does not want to be clicked says so to its window here.
    DWORD_PTR area = HTCLIENT;
    SendMessageTimeoutW(mouse_, WM_NCHITTEST, 0, MAKELPARAM(screen.x, screen.y), SMTO_ABORTIFHUNG, 100, &area);
    if (area != HTCLIENT && button == 0 && mouse_ == top) {
        // The frame has a loop of its own that follows the real mouse, which is
        // elsewhere. Only the buttons in the title bar make sense from afar.
        const WPARAM command = area == HTCLOSE ? SC_CLOSE : area == HTMAXBUTTON ? (IsZoomed(top) ? SC_RESTORE : SC_MAXIMIZE) : 0;
        return command ? PostMessageW(top, WM_SYSCOMMAND, command, 0) : true;
    }
    const auto now = GetTickCount64();
    const bool again = click_.window == mouse_ && click_.button == button && click_.count == 1 && now - click_.time <= GetDoubleClickTime()
        && std::abs(click_.place.x - screen.x) <= GetSystemMetrics(SM_CXDOUBLECLK) && std::abs(click_.place.y - screen.y) <= GetSystemMetrics(SM_CYDOUBLECLK);
    click_ = {mouse_, button, again ? 2u : 1u, screen, now};
    const bool twice = again && (GetClassLongPtrW(mouse_, GCL_STYLE) & CS_DBLCLKS);
    buttons_.insert(button);
    clicked_ = mouse_;
    return PostMessageW(mouse_, BUTTONS[button][twice ? 2 : 1], state(), place);
}
}
