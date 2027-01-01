/* The start of a program of clang on core/wasmcore.js, and the calls of the core that need more than wider integers. */
#include <stdarg.h>
#define VOS_C
#include "nap.h"
int nap_state;
i64 nap_sp;
char nap_stack[1 << 20];
struct nap_data nap_data;
struct vos_exec vos_exec;
#define CORE(name) __attribute__((import_module("env"), import_name(#name))) core_##name
i64 CORE(open)(i64 path, i64 flags, i64 mode);
i64 CORE(fcntl)(i64 fd, i64 cmd, i64 arg);
i64 CORE(ioctl)(i64 fd, i64 cmd, i64 arg);
i64 CORE(sigaction)(i64 s, i64 act, i64 old);
void CORE(_exit)(i64 code);
void CORE(abort)(void);
void CORE(__wasmgen_yield)(void);

int open(const char *path, int flags, ...)
{
    va_list ap; int mode = 0;
    va_start(ap, flags); if (flags & 64) mode = va_arg(ap, int); va_end(ap);
    return WAIT(core_open((i64)path, flags, mode));
}
int fcntl(int fd, int cmd, ...)             /* a pointer goes with locks (5..7) and with setpgid (1780) */
{
    va_list ap; i64 a;
    va_start(ap, cmd); a = cmd >= 5 && cmd <= 7 || cmd == 1780 ? va_arg(ap, i64) : va_arg(ap, int); va_end(ap);
    return WAIT(core_fcntl(fd, cmd, a));
}
int ioctl(int fd, unsigned long cmd, ...)
{
    va_list ap; i64 a;
    va_start(ap, cmd); a = va_arg(ap, i64); va_end(ap);
    return WAIT(core_ioctl(fd, cmd, a));
}
extern char **environ;
int execve(const char *path, char *const *argv, char *const *envp)
{
    vos_exec.argv = (i64)argv; vos_exec.envp = (i64)envp; vos_exec.path = (i64)path;
    nap(); awake();
    return vos_exec.result;
}
int execv(const char *path, char *const *argv) { return execve(path, argv, environ); }
_Noreturn void _exit(int code) { core__exit(code); __builtin_trap(); }
_Noreturn void abort(void) { core_abort(); __builtin_trap(); }
/* fork and exec at once (core/wasmcore.js, spawnProcess): the struct is described there.  Not more than 0: an older core,
   which does not know the number and finds no descriptor -1. */
int vos_spawn(const i64 *what) { return core_fcntl(-1, 1785, (i64)what); }
double sqrt(double x) { return __builtin_sqrt(x); }

/* The core calls a handler by its exported name: it knows one, vos_signal, under the address 4096 (see link.py). */
typedef void (*Handler)(int);
static Handler handlers[65];
int sigaction(int s, const void *act, void *old)
{
    i64 a[32], *o = old; Handler was = s > 0 && s < 65 ? handlers[s] : 0; int r;
    if (act) { __builtin_memcpy(a, act, 152); if (a[0] > 1) a[0] = 4096; }
    r = core_sigaction(s, act ? (i64)a : 0, (i64)old);
    if (r < 0) return r;
    if (o && o[0] == 4096) o[0] = (i64)was;
    if (act) handlers[s] = *(Handler *)act;
    return r;
}
void vos_handle(i64 s) { if ((i64)handlers[s] > 1) handlers[s](s); }

void os_sleep(void) { core___wasmgen_yield(); if (asleep()) { nap(); awake(); } }
int vos_left;

int fsync(int fd) { return fcntl(fd, 1) < 0 ? -1 : 0; }   /* files are in memory; F_GETFD finds a wrong number */
int fdatasync(int fd) { return fsync(fd); }

/* what clang calls for a 128-bit product (compiler-rt) */
typedef union { __int128 v; struct { uint64_t lo, hi; } s; } W128;
__int128 __multi3(__int128 a, __int128 b)
{
    W128 x = { a }, y = { b }, r;
    uint64_t al = (uint32_t)x.s.lo, ah = x.s.lo >> 32, bl = (uint32_t)y.s.lo, bh = y.s.lo >> 32;
    uint64_t t = al * bl, lo = (uint32_t)t, m = ah * bl + (t >> 32), n = al * bh + (uint32_t)m;
    r.s.lo = n << 32 | lo;
    r.s.hi = ah * bh + (m >> 32) + (n >> 32) + x.s.hi * y.s.lo + x.s.lo * y.s.hi;
    return r.v;
}
