#include "probe.h"
#include <assert.h>

int main(void) {
    assert(!blood_thread_enter());
    assert(probe((const uint8_t *)"abc", 3) == 3 && !blood_last_trap_code());
    assert(!probe(NULL, 0) && !blood_last_trap_code());
    assert(!probe(NULL, 1) && blood_last_trap_code());
    blood_thread_leave();
}
