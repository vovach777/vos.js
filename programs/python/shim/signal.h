#ifndef VOS_SIGNAL_H
#define VOS_SIGNAL_H
#include_next <signal.h>
#define SIGTRAP 5
#define SIGBUS 7
#define SIGTTIN 21
#define SIGTTOU 22
#define SIGURG 23
#define SIGVTALRM 26
#define SIGPROF 27
#define SIGIO 29
#define SIGSYS 31
#define NSIG 65
#define SA_ONSTACK 0x08000000
/* The core of vos.js knows SA_RESTART handlers only and answers EINVAL to the others.
   CPython installs handlers without it to get EINTR; port.c adds the flag, so a handler
   runs, and the interrupted call goes on. */
int vos_sigaction(int, const struct sigaction *, struct sigaction *);
#define sigaction(s, a, o) vos_sigaction(s, a, o)
#endif
