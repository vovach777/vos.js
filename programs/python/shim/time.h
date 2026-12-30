#ifndef VOS_TIME_H
#define VOS_TIME_H
#include_next <time.h>
int clock_getres(clockid_t, struct timespec *);
#endif
