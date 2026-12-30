#ifndef VOS_STDLIB_H
#define VOS_STDLIB_H
#include_next <stdlib.h>
#include <stddef.h>
#define MB_CUR_MAX 4
size_t mbstowcs(wchar_t *, const char *, size_t), wcstombs(char *, const wchar_t *, size_t);
int mbtowc(wchar_t *, const char *, size_t);
int setenv(const char *, const char *, int), unsetenv(const char *);
#endif
