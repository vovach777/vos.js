#ifndef VOS_PWD_H
#define VOS_PWD_H
#include_next <pwd.h>
struct passwd *getpwnam(const char *);
#endif
