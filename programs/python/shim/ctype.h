#ifndef VOS_CTYPE_H
#define VOS_CTYPE_H
#include_next <ctype.h>
#define isascii(c) ((unsigned)(c) < 128)
#endif
