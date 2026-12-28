// The program of a run and everything it starts.
#pragma once
#include "platform.h"

namespace host {
class App {
    Handle job_, news_, process_;
    int alive() const;
public:
    /// `command` is a complete command line. The program inherits the working
    /// directory and environment; what it prints goes to our standard error.
    explicit App(std::wstring command);
    HANDLE job() const { return job_.get(); }
    /// Returns once nothing of it is left, with the exit code of the program.
    DWORD wait();
    /// Asks its windows to close and ends what is left after a moment. Called
    /// from another thread than `wait`.
    void stop();
};
}
