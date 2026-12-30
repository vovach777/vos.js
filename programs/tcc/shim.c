/* tcc built by clang, as a program of core/wasmcore.js.

   clang builds for wasm64, so long and pointers have 8 bytes, as in the programs of tcc itself; wasm-opt then makes
   the addresses of the memory 32 bits wide (--memory64-lowering).  What is left between the two worlds:

   1. The core passes every integer as i64 and clang an int as i32: the functions below widen them.
   2. The core puts a process to sleep by unwinding its stack and enters it again from the top; the memory stays.
      wasm-opt --asyncify makes the functions able to do that: on the way out they put their variables into nap_stack,
      on the way in they take them back and go on from the same call.  See WAIT and nap.s.
   3. setjmp of tcc and _exit() are exceptions of wasm. */
#include <stdarg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef int64_t i64;
#define CORE(name) __attribute__((import_module("env"), import_name(#name))) core_##name
i64 CORE(read)(i64 fd, i64 p, i64 n);
i64 CORE(write)(i64 fd, i64 p, i64 n);
i64 CORE(open)(i64 path, i64 flags, i64 mode);
i64 CORE(close)(i64 fd);
i64 CORE(lseek)(i64 fd, i64 offset, i64 whence);
i64 CORE(unlink)(i64 path);
i64 CORE(remove)(i64 path);
i64 CORE(getcwd)(i64 p, i64 n);
i64 CORE(realpath)(i64 path, i64 p);
void CORE(__wasmgen_yield)(void);
i64 CORE(getenv)(i64 name);
i64 CORE(gettimeofday)(i64 tv, i64 tz);
i64 CORE(time)(i64 t);
i64 CORE(localtime)(i64 t);
i64 CORE(__errno_location)(void);
double CORE(strtod)(i64 s, i64 end);
float CORE(strtof)(i64 s, i64 end);
double CORE(ldexpl)(double x, i64 n);

int close(int fd) { return core_close(fd); }
long lseek(int fd, long offset, int whence) { return core_lseek(fd, offset, whence); }
int unlink(const char *path) { return core_unlink((i64)path); }
int remove(const char *path) { return core_remove((i64)path); }
char *getcwd(char *p, size_t n) { return (char *)core_getcwd((i64)p, n); }
char *realpath(const char *path, char *p) { return (char *)core_realpath((i64)path, (i64)p); }
char *getenv(const char *name) { return (char *)core_getenv((i64)name); }
int gettimeofday(void *tv, void *tz) { return core_gettimeofday((i64)tv, (i64)tz); }
long time(long *t) { return core_time((i64)t); }
struct tm *localtime(const long *t) { return (struct tm *)core_localtime((i64)t); }
int *__errno_location(void) { return (int *)core___errno_location(); }
double strtod(const char *s, char **end) { return core_strtod((i64)s, (i64)end); }
double strtold(const char *s, char **end) { return core_strtod((i64)s, (i64)end); }     /* long double is double, see build.sh */
float strtof(const char *s, char **end) { return core_strtof((i64)s, (i64)end); }
double ldexpl(double x, int n) { return core_ldexpl(x, n); }
int open(const char *path, int flags, ...)
{
    va_list ap;
    int mode = 0;
    va_start(ap, flags);
    if (flags & 64) mode = va_arg(ap, int);     /* O_CREAT */
    va_end(ap);
    return core_open((i64)path, flags, mode);
}

/* ---------------------------------------------------------------- sleep */

/* The core sets this global when a call has put the process to sleep */
__asm__(".globaltype __cs_suspend, i64\n.globl __cs_suspend\n__cs_suspend:\n");
static int asleep(void) { i64 v; __asm__ volatile ("global.get __cs_suspend\nlocal.set %0" : "=r"(v)); return v != 0; }
static void set_asleep(i64 v) { __asm__ volatile ("local.get %0\nglobal.set __cs_suspend" :: "r"(v) : "memory"); }

__attribute__((import_module("asyncify"), import_name("stop_unwind"))) void stop_unwind(void);
__attribute__((import_module("asyncify"), import_name("start_rewind"))) void start_rewind(uint32_t);
void nap(void);                                 /* nap.s */
int nap_state;                                  /* 0 awake, 1 falling asleep, 2 waking up */
i64 nap_sp;                                     /* the stack pointer of the sleeper */
struct { uint32_t cur, end; } nap_data;         /* the free part of nap_stack; its overflow is a trap */
static char nap_stack[1 << 20];

/* A call of the core that may sleep.  The core wants the same call again after the sleep */
#define WAIT(call) ({ i64 r_; while (r_ = (call), asleep()) { nap(); set_asleep(0); } r_; })

/* Other processes and Ctrl-C get their turn */
void os_sleep(void) { core___wasmgen_yield(); if (asleep()) { nap(); set_asleep(0); } }

/* tcc reads a file by 8 KB, so this is often enough */
long read(int fd, void *p, size_t n) { if (fd) os_sleep(); return WAIT(core_read(fd, (i64)p, n)); }
long write(int fd, const void *p, size_t n) { return WAIT(core_write(fd, (i64)p, n)); }

int main(int argc, char **argv);
void __wasmgen_atexit(void);                    /* flushes stdio */
static int status;
/* exit.s: calls f, and leave() inside it comes back here.  LLVM 18 stumbles over setjmp in this file. */
void until_exit(void (*f)(int, char **), int argc, char **argv);
_Noreturn void leave(void);
_Noreturn void _exit(int code) { status = code; leave(); }
static void run(int argc, char **argv) { status = main(argc, argv); __wasmgen_atexit(); }

/* It must not have a frame on the stack in memory: the sleeper below owns that stack */
__attribute__((export_name("start"))) i64 start(i64 argc, i64 argv)
{
    if (nap_state == 1) { nap_state = 2; start_rewind((uint32_t)(uintptr_t)&nap_data); }
    else { nap_data.cur = (uint32_t)(uintptr_t)nap_stack; nap_data.end = nap_data.cur + sizeof nap_stack; }
    set_asleep(0);
    until_exit(run, argc, (char **)argv);
    if (nap_state == 1) { stop_unwind(); set_asleep(1); }
    return status;
}

/* ---------------------------------------------------------------- setjmp of LLVM 18

   A function with setjmp has a table: which call of setjmp (label) filled which jmp_buf (id).  LLVM allocates it with
   room for 4 entries of 8 bytes and the end mark, and passes the size with it. */
typedef struct { uint32_t id, label; } Entry;
static uint32_t new_size;
uint32_t getTempRet0(void) { return new_size; }
Entry *saveSetjmp(uintptr_t *env, uint32_t label, Entry *table, uint32_t size)
{
    static uint32_t ids;
    uint32_t i;
    *env = ++ids;
    for (i = 0; i < size && table[i].id; i++) {}
    if (i == size) {
        size *= 2;
        table = realloc(table, (size + 1) * sizeof *table);
        if (!table) __builtin_trap();
    }
    table[i].id = ids; table[i].label = label; table[i + 1].id = 0;
    new_size = size;
    return table;
}
uint32_t testSetjmp(uintptr_t id, const Entry *table, uint32_t size)
{
    for (uint32_t i = 0; i < size && table[i].id; i++) if (table[i].id == id) return table[i].label;
    return 0;
}
_Noreturn void __wasm_longjmp(void *env, int value)
{
    static struct { void *env; int value; } arg;
    arg.env = env; arg.value = value ? value : 1;
    __builtin_wasm_throw(1, &arg);
}
