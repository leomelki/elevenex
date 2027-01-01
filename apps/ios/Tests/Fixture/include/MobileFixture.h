#ifndef MOBILE_FIXTURE_H
#define MOBILE_FIXTURE_H

// A single deterministic offline transcript for the SwiftPM binding test.
int fixture_frees(void);
int fixture_stores(void);
int fixture_closes(void);
int fixture_failures(void);

#endif
