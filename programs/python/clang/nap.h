/* Sleep in the middle of the work, for code of clang.  The core puts a process to sleep by raising __cs_suspend and expects
   the program to leave start(); wasm-opt --asyncify teaches every function to leave and to come back to the same place. */
#include <stdint.h>
typedef int64_t i64;
#ifdef VOS_C
__asm__(".globaltype __cs_suspend, i64\n.globl __cs_suspend\n__cs_suspend:\n.globaltype __stack_pointer, i64\n");
#else
__asm__(".globaltype __cs_suspend, i64\n.globaltype __stack_pointer, i64\n");
#endif
static int asleep(void) { i64 v; __asm__ volatile ("global.get __cs_suspend\nlocal.set %0" : "=r"(v)); return v != 0; }
static void awake(void) { __asm__ volatile ("i64.const 0\nglobal.set __cs_suspend" ::: "memory"); }
__attribute__((import_module("asyncify"), import_name("stop_unwind"))) void stop_unwind(void);
__attribute__((import_module("asyncify"), import_name("start_rewind"))) void start_rewind(uint32_t);
void nap(void);
extern int nap_state;                           /* 0 awake, 1 going to sleep, 2 waking up */
extern i64 nap_sp;                              /* the stack of clang at that moment */
extern char nap_stack[1 << 20];
extern struct nap_data { uint32_t cur, end; } nap_data;
/* a call that puts us to sleep is made again after it: the core gives the answer then */
#define WAIT(call) ({ i64 r_; for (;;) { r_ = (call); if (!asleep()) break; nap(); awake(); } r_; })
extern struct vos_exec { i64 path, argv, envp, result; } vos_exec;       /* entry.c */
