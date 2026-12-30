#ifndef VOS_RESOURCE_H
#define VOS_RESOURCE_H
#include_next <sys/resource.h>
typedef unsigned long rlim_t;
struct rlimit { rlim_t rlim_cur, rlim_max; };
#define RLIM_INFINITY (~0UL)
#define RLIMIT_CORE 4
int getrlimit(int, struct rlimit *), setrlimit(int, const struct rlimit *);
#endif
