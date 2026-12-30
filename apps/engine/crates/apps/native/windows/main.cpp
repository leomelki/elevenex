// Starts one app of a task and shows its windows. Started by the engine, once
// for each run; `src/wire.rs` is who talks to it.
#include "app.h"
#include "encoder.h"
#include "scene.h"
#include "screen.h"
#include "wire.h"
#include <iostream>
#include <memory>
#include <objbase.h>
#include <shellapi.h>
#include <thread>

namespace host {
bool interactive() {
    DWORD session = 0;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || !session) return false;
    const HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!input) return false;
    wchar_t ours[128]{}, now[128]{};
    DWORD needed = 0;
    const bool same = GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), UOI_NAME, ours, sizeof ours, &needed)
        && GetUserObjectInformationW(input, UOI_NAME, now, sizeof now, &needed) && !_wcsicmp(ours, now);
    CloseDesktop(input);
    return same;
}
bool owns(HANDLE job, HWND window) {
    DWORD id = 0;
    GetWindowThreadProcessId(window, &id);
    const Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id));
    BOOL member = FALSE;
    return process && IsProcessInJob(process.get(), job, &member) && member;
}

/// Until the engine closes our input.
static void listen(App& app, Screen& screen) {
    std::string buffer;
    char bytes[4096];
    DWORD count = 0;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), bytes, sizeof bytes, &count, nullptr) && count) {
        buffer.append(bytes, count);
        size_t end;
        while ((end = buffer.find('\n')) != std::string::npos) {
            screen.order(buffer.substr(0, end));
            buffer.erase(0, end + 1);
        }
    }
    app.stop();
}
/// Once: whether the app has shown anything at all.
static void announce(HANDLE job) {
    while (windows(job).empty()) Sleep(200);
    wire::tell("window");
}

static int run(std::wstring command) {
    if (!interactive()) { wire::tell("problem windows-session"); return 1; }
    std::unique_ptr<App> app;
    try { app = std::make_unique<App>(std::move(command)); }
    catch (const std::exception& error) { wire::tell(std::string("failed ") + error.what()); return 1; }
    wire::tell("started");
    Screen screen(app->job());
    // They end with the process.
    std::thread([&] { listen(*app, screen); }).detach();
    std::thread([&] { announce(app->job()); }).detach();
    std::thread([&] {
        if (SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) screen.run();
    }).detach();
    const DWORD code = app->wait();
    wire::tell("exited " + std::to_string(int32_t(code)));
    // Not `return`: threads above still use what is on this stack.
    FlushFileBuffers(GetStdHandle(STD_OUTPUT_HANDLE));
    ExitProcess(0);
}
}

int wmain(int count, wchar_t** arguments) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    const std::wstring mode = count > 1 ? arguments[1] : L"";
    if (mode == L"run" && count == 3) return host::run(arguments[2]);
    if (mode == L"check") {
        if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
        const char* problem = !host::interactive() ? "windows-session" : !host::Encoder::available() ? "windows-capture" : nullptr;
        if (!problem) {
            // The whole way, so that a machine without graphics says so now.
            try { host::Scene(nullptr, 64, 4096); } catch (const std::exception&) { problem = "windows-capture"; }
        }
        std::cout << (problem ? problem : "ready") << std::endl;
        return 0;
    }
    if (mode == L"settings") {
        const auto opened = ShellExecuteW(nullptr, L"open", L"ms-settings:about", nullptr, nullptr, SW_SHOWNORMAL);
        return reinterpret_cast<INT_PTR>(opened) > 32 ? 0 : 1;
    }
    return 2;
}
