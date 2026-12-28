// Shows the app for as long as somebody looks.
#pragma once
#include "platform.h"
#include <condition_variable>
#include <deque>
#include <mutex>

namespace host {
class Screen {
    HANDLE job_;
    Handle asked_;
    std::mutex turn_;
    std::deque<std::string> orders_;
public:
    explicit Screen(HANDLE job);
    /// A line of the engine.
    void order(std::string line);
    /// Carries out orders for as long as the process runs.
    void run();
private:
    struct Watch;
    bool take(std::string& line);
    void obey(const std::string& line, std::unique_ptr<Watch>& watch);
    void still(uint32_t id);
};
}
