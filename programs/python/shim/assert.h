/* C11 7.2p3: static_assert is a macro of this header. */
#include_next <assert.h>
#ifndef static_assert
#define static_assert _Static_assert
#endif
