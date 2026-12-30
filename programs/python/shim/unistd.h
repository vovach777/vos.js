#ifndef VOS_UNISTD_H
#define VOS_UNISTD_H
#include_next <unistd.h>
extern char **environ;
gid_t getegid(void);
pid_t getpgrp(void);
int setpgid(pid_t, pid_t), link(const char *, const char *), getpagesize(void);
int chown(const char *, uid_t, gid_t), lchown(const char *, uid_t, gid_t);
#endif
