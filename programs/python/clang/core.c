/* The calls of the core.  It takes and gives every integer as 64 bits, clang passes an int as 32: the functions below widen
   them.  The headers are not included on purpose, a pointer is a long here. */
#include "nap.h"
#define CORE(name, type) __attribute__((import_module("env"), import_name(#name))) type core_##name
CORE(isatty, i64)(i64);
int isatty(int a0) { return core_isatty(a0); }
CORE(__errno_location, i64)(void);
long __errno_location(void) { return core___errno_location(); }
CORE(getpid, i64)(void);
int getpid(void) { return core_getpid(); }
CORE(kill, i64)(i64, i64);
int kill(int a0, int a1) { return WAIT(core_kill(a0, a1)); }
CORE(lseek, i64)(i64, i64, i64);
long lseek(int a0, long a1, int a2) { return core_lseek(a0, a1, a2); }
CORE(setvbuf, i64)(i64, i64, i64, i64);
int setvbuf(long a0, long a1, int a2, long a3) { return core_setvbuf(a0, a1, a2, a3); }
CORE(fstat, i64)(i64, i64);
int fstat(int a0, long a1) { return core_fstat(a0, a1); }
CORE(sigemptyset, i64)(i64);
int sigemptyset(long a0) { return core_sigemptyset(a0); }
CORE(clock_gettime, i64)(i64, i64);
int clock_gettime(int a0, long a1) { return core_clock_gettime(a0, a1); }
CORE(localtime_r, i64)(i64, i64);
long localtime_r(long a0, long a1) { return core_localtime_r(a0, a1); }
CORE(gmtime_r, i64)(i64, i64);
long gmtime_r(long a0, long a1) { return core_gmtime_r(a0, a1); }
CORE(close, i64)(i64);
int close(int a0) { return core_close(a0); }
CORE(read, i64)(i64, i64, i64);
long read(int a0, long a1, long a2) { return WAIT(core_read(a0, a1, a2)); }
CORE(stat, i64)(i64, i64);
int stat(long a0, long a1) { return core_stat(a0, a1); }
CORE(write, i64)(i64, i64, i64);
long write(int a0, long a1, long a2) { return WAIT(core_write(a0, a1, a2)); }
CORE(readlink, i64)(i64, i64, i64);
long readlink(long a0, long a1, long a2) { return core_readlink(a0, a1, a2); }
CORE(realpath, i64)(i64, i64);
long realpath(long a0, long a1) { return core_realpath(a0, a1); }
CORE(getcwd, i64)(i64, i64);
long getcwd(long a0, long a1) { return core_getcwd(a0, a1); }
CORE(dup, i64)(i64);
int dup(int a0) { return core_dup(a0); }
CORE(opendir, i64)(i64);
long opendir(long a0) {
    /* The core takes 280 bytes for each and never gives them back.  They lie in HEAP_GAP of wasm_libc.c, 4 MB; past it
       is the heap. */
    static int dirs;
    if (dirs == 4 * 1024 * 1024 / 280 - 8) { *(int *)__errno_location() = 12; return 0; }       /* ENOMEM */
    dirs++;
    return core_opendir(a0);
}
CORE(readdir, i64)(i64);
long readdir(long a0) { return core_readdir(a0); }
CORE(closedir, i64)(i64);
int closedir(long a0) { return core_closedir(a0); }
CORE(dup2, i64)(i64, i64);
int dup2(int a0, int a1) { return core_dup2(a0, a1); }
CORE(chdir, i64)(i64);
int chdir(long a0) { return core_chdir(a0); }
CORE(fork, i64)(void);
int fork(void) { return WAIT(core_fork()); }
CORE(__libpy_raise, i64)(i64);
int __libpy_raise(int a0) { return core___libpy_raise(a0); }
CORE(lstat, i64)(i64, i64);
int lstat(long a0, long a1) { return core_lstat(a0, a1); }
CORE(access, i64)(i64, i64);
int access(long a0, int a1) { return core_access(a0, a1); }
CORE(fchmod, i64)(i64, i64);
int fchmod(int a0, unsigned a1) { return core_fchmod(a0, a1); }
CORE(chmod, i64)(i64, i64);
int chmod(long a0, unsigned a1) { return core_chmod(a0, a1); }
CORE(fchown, i64)(i64, i64, i64);
int fchown(int a0, unsigned a1, unsigned a2) { return core_fchown(a0, a1, a2); }
CORE(mkdir, i64)(i64, i64);
int mkdir(long a0, unsigned a1) { return core_mkdir(a0, a1); }
CORE(rename, i64)(i64, i64);
int rename(long a0, long a1) { return core_rename(a0, a1); }
CORE(rmdir, i64)(i64);
int rmdir(long a0) { return core_rmdir(a0); }
CORE(unlink, i64)(i64);
int unlink(long a0) { return core_unlink(a0); }
CORE(utimes, i64)(i64, i64);
int utimes(long a0, long a1) { return core_utimes(a0, a1); }
CORE(sched_yield, i64)(void);
int sched_yield(void) { return WAIT(core_sched_yield()); }
CORE(geteuid, i64)(void);
unsigned geteuid(void) { return core_geteuid(); }
CORE(getgid, i64)(void);
unsigned getgid(void) { return core_getgid(); }
CORE(getppid, i64)(void);
int getppid(void) { return core_getppid(); }
CORE(getuid, i64)(void);
unsigned getuid(void) { return core_getuid(); }
CORE(waitpid, i64)(i64, i64, i64);
int waitpid(int a0, long a1, int a2) { return WAIT(core_waitpid(a0, a1, a2)); }
CORE(wait, i64)(i64);
int wait(long a0) { return WAIT(core_wait(a0)); }
CORE(symlink, i64)(i64, i64);
int symlink(long a0, long a1) { return core_symlink(a0, a1); }
CORE(pread, i64)(i64, i64, i64, i64);
long pread(int a0, long a1, long a2, long a3) { return WAIT(core_pread(a0, a1, a2, a3)); }
CORE(pipe, i64)(i64);
int pipe(long a0) { return core_pipe(a0); }
CORE(pwrite, i64)(i64, i64, i64, i64);
long pwrite(int a0, long a1, long a2, long a3) { return WAIT(core_pwrite(a0, a1, a2, a3)); }
CORE(ftruncate, i64)(i64, i64);
int ftruncate(int a0, long a1) { return core_ftruncate(a0, a1); }
CORE(sysconf, i64)(i64);
long sysconf(int a0) { return core_sysconf(a0); }
CORE(clock, i64)(void);
long clock(void) { return core_clock(); }
CORE(time, i64)(i64);
long time(long a0) { return core_time(a0); }
CORE(strftime, i64)(i64, i64, i64, i64);
long strftime(long a0, long a1, long a2, long a3) { return core_strftime(a0, a1, a2, a3); }
CORE(mktime, i64)(i64);
long mktime(long a0) { return core_mktime(a0); }
CORE(getrusage, i64)(i64, i64);
int getrusage(int a0, long a1) { return core_getrusage(a0, a1); }
CORE(nanosleep, i64)(i64, i64);
int nanosleep(long a0, long a1) { return WAIT(core_nanosleep(a0, a1)); }
CORE(gettimeofday, i64)(i64, i64);
int gettimeofday(long a0, long a1) { return core_gettimeofday(a0, a1); }
CORE(usleep, i64)(i64);
int usleep(unsigned a0) { return WAIT(core_usleep(a0)); }
CORE(strtod, double)(i64, i64);
double strtod(long a0, long a1) { return core_strtod(a0, a1); }
CORE(__wasmgen_popen, i64)(i64, i64);
int __wasmgen_popen(long a0, long a1) { return core___wasmgen_popen(a0, a1); }
CORE(__wasmgen_pclose, i64)(i64);
int __wasmgen_pclose(int a0) { return core___wasmgen_pclose(a0); }
