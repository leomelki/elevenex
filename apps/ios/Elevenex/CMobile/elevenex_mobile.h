#ifndef ELEVENEX_MOBILE_H
#define ELEVENEX_MOBILE_H

#include <stdint.h>

// Inputs are borrowed NUL-terminated UTF-8. Only saved_json may be NULL.
uint64_t ex_mobile_create(const char *profile_dir, const char *saved_json);
int32_t ex_mobile_send(uint64_t handle, const char *command_json);
// One blocking consumer per handle. Release each non-NULL result exactly once.
char *ex_mobile_next(uint64_t handle, uint32_t timeout_ms);
void ex_mobile_free(char *event_json);
void ex_mobile_close(uint64_t handle);

#endif
