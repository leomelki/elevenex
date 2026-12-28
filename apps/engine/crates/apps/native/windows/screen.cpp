#include "screen.h"
#include "encoder.h"
#include "input.h"
#include "scene.h"
#include "wire.h"
#include <algorithm>

namespace host {
/// Pictures on their way to whoever looks. More would only make them late.
static constexpr uint32_t AHEAD = 3;
/// The largest side of a picture for an agent: models see no more.
static constexpr int STILL = 1568;

struct Screen::Watch {
    Scene scene;
    Input input;
    std::unique_ptr<Encoder> encoder;
    SIZE size{};
    std::vector<BYTE> pixels;
    std::string state;
    /// Which windows and size a click refers to.
    uint32_t fresh = 0, sent = 0, shown = 0;
    bool whole = true, changed = true, stale = true, news = false;
    ULONGLONG looked = 0, drawn = 0, cost = 0;

    explicit Watch(HANDLE job) : scene(job, Encoder::AXIS, Encoder::PIXELS), input(job) {}

    void say(const char* now) {
        if (state != now) wire::tell(std::string("screen ") + (state = now));
    }
    /// Do what is due, and say how long there is nothing to do.
    DWORD step() {
        const auto now = GetTickCount64();
        if (now - looked >= 100 || !looked) {
            looked = now;
            if (!interactive()) { say("locked"); input.release(); return 1000; }
            if (scene.look()) changed = true;
            if (scene.empty()) { say("waiting"); return 250; }
        }
        if (state == "locked" && !interactive()) return 1000;
        news = scene.refresh() || news;
        if (!scene.ready()) return 100;
        const bool behind = sent - shown >= AHEAD;
        // Leave the machine to the app: at most a third of the time is ours.
        const auto pause = std::clamp<ULONGLONG>(cost * 3, 16, 200), since = now - drawn;
        if (behind || !(news || changed || whole)) return 100;
        if (since < pause) return DWORD(pause - since);
        const auto began = GetTickCount64();
        scene.draw(pixels);
        if (!encoder || scene.size().cx != size.cx || scene.size().cy != size.cy) {
            size = scene.size();
            encoder.reset();
            encoder = std::make_unique<Encoder>(int(size.cx), int(size.cy));
            changed = true;
        }
        bool key = false;
        const auto bytes = encoder->encode(pixels, whole || changed, key);
        news = false;
        drawn = now;
        cost = (cost + GetTickCount64() - began + 1) / 2;
        if (bytes.empty()) return 0;
        // Something that depends on a picture nobody has.
        if ((whole || changed) && !key) return 0;
        if (changed) ++fresh;
        wire::picture(uint16_t(size.cx), uint16_t(size.cy), uint8_t((key ? wire::Key : 0) | (changed ? wire::Fresh : 0)), bytes);
        ++sent;
        whole = changed = false;
        say("live");
        return 0;
    }
};

Screen::Screen(HANDLE job) : job_(job), asked_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}

void Screen::order(std::string line) {
    const std::lock_guard guard(turn_);
    orders_.push_back(std::move(line));
    SetEvent(asked_.get());
}
bool Screen::take(std::string& line) {
    const std::lock_guard guard(turn_);
    if (orders_.empty()) return false;
    line = std::move(orders_.front());
    orders_.pop_front();
    return true;
}

void Screen::obey(const std::string& line, std::unique_ptr<Watch>& watch) {
    std::istringstream words(line);
    uint32_t id = 0;
    std::string kind;
    words >> id >> kind;
    if (kind == "watch") {
        watch.reset();
        watch = std::make_unique<Watch>(job_);
        return wire::receipt(id, wire::Accepted);
    }
    if (kind == "unwatch") { watch.reset(); return wire::receipt(id, wire::Accepted); }
    if (kind == "still") return still(id);
    if (!watch) return wire::receipt(id, wire::Unavailable);
    if (kind == "shown") { words >> watch->shown; return; }
    if (kind == "whole") { watch->whole = true; return; }
    if (kind == "release") { watch->input.release(); return wire::receipt(id, wire::Accepted); }
    uint32_t fresh = 0;
    words >> fresh;
    // What was clicked is not what is there now.
    const bool stale = fresh != watch->fresh || watch->changed;
    wire::receipt(id, watch->input.apply(kind, words, watch->scene, stale) ? wire::Accepted : wire::Unavailable);
}

void Screen::still(uint32_t id) {
    if (!interactive()) return wire::receipt(id, wire::Unavailable);
    Scene scene(job_, STILL, STILL * STILL);
    scene.look();
    if (scene.empty()) return wire::receipt(id, wire::Unavailable);
    for (const auto deadline = GetTickCount64() + 2000; !scene.ready() && GetTickCount64() < deadline;) {
        WaitForSingleObject(scene.news(), 50);
        scene.look();
        scene.refresh();
    }
    if (!scene.ready()) return wire::receipt(id, wire::Unavailable);
    std::vector<BYTE> pixels;
    scene.draw(pixels);
    wire::still(id, png(pixels, scene.size()));
}

void Screen::run() {
    std::unique_ptr<Watch> watch;
    for (;;) {
        DWORD pause = INFINITE;
        try {
            for (std::string line; take(line);) obey(line, watch);
            if (watch) pause = watch->step();
        } catch (const std::exception& error) {
            watch.reset();
            if (!Encoder::available()) wire::tell("problem windows-capture");
            wire::tell(std::string("screen failed ") + error.what());
        }
        const HANDLE events[] = {asked_.get(), watch ? watch->scene.news() : nullptr};
        if (pause) WaitForMultipleObjects(watch ? 2 : 1, events, FALSE, pause);
    }
}
}
