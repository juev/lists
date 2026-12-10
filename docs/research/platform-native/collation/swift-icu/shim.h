#ifndef LISTS_R165_PROBE_SHIM_H
#define LISTS_R165_PROBE_SHIM_H

#include <stdint.h>

void *r165_probe_open(void);
void r165_probe_close(void *collator);
/* -1, 0, 1 are order (2 means an ICU or argument error). */
int32_t r165_probe_compare(void *collator, const uint8_t *a, int32_t a_len,
                          const uint8_t *b, int32_t b_len);

#endif
