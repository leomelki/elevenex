#include "app.h"

namespace host {
static constexpr ULONG_PTR STOP = 1;
static constexpr DWORD POLITE = 1500;

App::App(std::wstring command)
    : job_(CreateJobObjectW(nullptr, nullptr)),
      news_(CreateIoCompletionPort(INVALID_HANDLE_VALUE, nullptr, 0, 1)),
      process_([&]() -> HANDLE {
    require(job_ && news_, "Windows could not set up a job for the app.");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT port{nullptr, news_.get()};
    require(SetInformationJobObject(job_.get(), JobObjectExtendedLimitInformation, &limits, sizeof limits)
        && SetInformationJobObject(job_.get(), JobObjectAssociateCompletionPortInformation, &port, sizeof port),
        "Windows could not set up a job for the app.");

    SECURITY_ATTRIBUTES inherit{sizeof inherit, nullptr, TRUE};
    Handle input(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, nullptr));
    HANDLE copy = nullptr;
    DuplicateHandle(GetCurrentProcess(), GetStdHandle(STD_ERROR_HANDLE), GetCurrentProcess(), &copy, 0, TRUE, DUPLICATE_SAME_ACCESS);
    Handle log(copy);
    require(input && log, "The app's output could not be connected.");

    // Only these handles are passed on, and the program is in the job from its
    // first instruction: nothing it starts can be missed.
    HANDLE handles[] = {input.get(), log.get()}, jobs[] = {job_.get()};
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &bytes);
    std::vector<BYTE> storage(bytes);
    STARTUPINFOEXW start{};
    start.StartupInfo.cb = sizeof start;
    start.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    start.StartupInfo.hStdInput = input.get();
    start.StartupInfo.hStdOutput = start.StartupInfo.hStdError = log.get();
    start.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    require(InitializeProcThreadAttributeList(start.lpAttributeList, 2, 0, &bytes)
        && UpdateProcThreadAttribute(start.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof handles, nullptr, nullptr)
        && UpdateProcThreadAttribute(start.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof jobs, nullptr, nullptr),
        "Windows could not set up a job for the app.");
    PROCESS_INFORMATION made{};
    const BOOL started = CreateProcessW(nullptr, command.data(), nullptr, nullptr, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &start.StartupInfo, &made);
    const DWORD error = GetLastError();
    DeleteProcThreadAttributeList(start.lpAttributeList);
    if (!started) {
        const bool missing = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
        throw std::runtime_error(missing ? "The program was not found."
            : error == ERROR_ELEVATION_REQUIRED ? "The program asks for administrator rights, which apps of a task do not get."
            : "Windows could not start the program (error " + std::to_string(error) + ").");
    }
    CloseHandle(made.hThread);
    return made.hProcess;
}()) {}

int App::alive() const {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION count{};
    require(QueryInformationJobObject(job_.get(), JobObjectBasicAccountingInformation, &count, sizeof count, nullptr),
        "Windows does not say whether the app still runs.");
    return int(count.ActiveProcesses);
}

struct Closing { HANDLE job; bool asked; };
static BOOL CALLBACK close(HWND window, LPARAM data) {
    auto& closing = *reinterpret_cast<Closing*>(data);
    if (IsWindowVisible(window) && owns(closing.job, window) && PostMessageW(window, WM_CLOSE, 0, 0)) closing.asked = true;
    return TRUE;
}

DWORD App::wait() {
    ULONGLONG deadline = 0;
    while (alive()) {
        DWORD news = 0;
        ULONG_PTR about = 0;
        OVERLAPPED* rest = nullptr;
        // Windows does not promise to deliver these, so look now and then.
        DWORD patience = 5000;
        if (deadline) {
            const auto now = GetTickCount64();
            if (now >= deadline) {
                TerminateJobObject(job_.get(), 1);
                patience = 50;
            } else patience = DWORD(deadline - now);
        }
        if (!GetQueuedCompletionStatus(news_.get(), &news, &about, &rest, patience)) continue;
        if (about == STOP && !deadline) {
            Closing closing{job_.get(), false};
            EnumWindows(close, reinterpret_cast<LPARAM>(&closing));
            deadline = GetTickCount64() + (closing.asked ? POLITE : 0);
        }
    }
    DWORD code = 0;
    GetExitCodeProcess(process_.get(), &code);
    return code;
}

void App::stop() { PostQueuedCompletionStatus(news_.get(), 0, STOP, nullptr); }
}
