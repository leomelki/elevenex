// Lets the engine, which gives its children only standard input, output and
// error, talk to a supervisor that was written for more descriptors.
#pragma once

/// Call it before anything else is opened. Returns the descriptor over which the
/// app is shown, or -1.
int connectPipes(void);
/// The supervisor gave up with this code before the app ran.
int reportFailure(int code);
