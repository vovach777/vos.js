#ifndef VOS_STRING_H
#define VOS_STRING_H
#include_next <string.h>
char *strsignal(int);
int strcoll(const char *, const char *);
size_t strxfrm(char *, const char *, size_t), strnlen(const char *, size_t);
void explicit_bzero(void *, size_t), *memrchr(const void *, int, size_t);
#endif
