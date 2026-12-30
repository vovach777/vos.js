#ifndef VOS_SYS_WAIT_H
#define VOS_SYS_WAIT_H
#include_next <sys/wait.h>
#define WCOREDUMP(s) ((s) & 0x80)
#endif
