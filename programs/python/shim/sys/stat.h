#ifndef VOS_SYS_STAT_H
#define VOS_SYS_STAT_H
#include_next <sys/stat.h>
#define S_ISUID 04000
#define S_ISGID 02000
#define S_ISVTX 01000
mode_t umask(mode_t);
#endif
