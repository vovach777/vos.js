/* the entry for the core: runs the program, comes back here to sleep, enters again at the same place */
#include "nap.h"
int vos_start(int argc, char **argv, char **envp);     /* port/start.c */
void exit(int);
/* not inline: --asyncify leaves start() as it is, and everything under it has to be taught */
__attribute__((noinline)) static void run(int argc, char **argv, char **envp) { exit(vos_start(argc, argv, envp)); }
/* exec is called from here and not from the depth of the program.  The host may have to fetch the new program, and then the
   core leaves this module by an exception of JavaScript and repeats the call later: frames of clang do not survive that. */
i64 __attribute__((import_module("env"), import_name("execve"))) core_execve(i64 path, i64 argv, i64 envp);

__attribute__((export_name("start"))) i64 start(i64 argc, i64 argv, i64 envp)
{
    awake();
    if (nap_state == 0) { nap_data.cur = (uint32_t)(uintptr_t)nap_stack; nap_data.end = nap_data.cur + sizeof nap_stack; }
    for (;;) {
        if (vos_exec.path) {
            vos_exec.result = core_execve(vos_exec.path, vos_exec.argv, vos_exec.envp);
            if (asleep()) return 0;         /* it worked: the core puts the new program in our place */
            vos_exec.path = 0;
        }
        if (nap_state == 1) { nap_state = 2; start_rewind((uint32_t)(uintptr_t)&nap_data); }
        run(argc, (char **)argv, (char **)envp);
        stop_unwind();                      /* run() comes back only to sleep */
        if (!vos_exec.path) break;
    }
    __asm__ volatile ("i64.const 1\nglobal.set __cs_suspend" ::: "memory");
    return 0;
}
