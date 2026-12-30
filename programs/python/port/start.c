/* The core gives the environment to main as the third argument.  CPython's main has two and
   looks for `environ`: Programs/python.c is compiled with -Dmain=vos_main. */
extern char **environ;
int vos_main(int, char **);
int main(int argc, char **argv, char **envp) { environ = envp; return vos_main(argc, argv); }
