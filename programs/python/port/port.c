/* What CPython wants of a C library and neither LibPy nor wasm_libc.c has.  More of it is
   taken from musl as it is: the list is in tools/build_python.sh. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <locale.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <wchar.h>

/* ---- the environment: getenv, setenv and execv see the same table ---- */
char **environ;
static int environ_is_ours;

static int env_find(const char *name, size_t len)
{
    int i;
    for (i = 0; environ && environ[i]; i++)
        if (!strncmp(environ[i], name, len) && environ[i][len] == '=')
            return i;
    return -1;
}
char *getenv(const char *name)
{
    size_t len = strlen(name);
    int i = env_find(name, len);
    return i < 0 ? NULL : environ[i] + len + 1;
}
int setenv(const char *name, const char *value, int replace)
{
    size_t len = strlen(name);
    int i, n = 0;
    char *s, **e;
    if (!len || strchr(name, '=')) { errno = EINVAL; return -1; }
    i = env_find(name, len);
    if (i >= 0 && !replace) return 0;
    if (!(s = malloc(len + strlen(value) + 2))) return -1;
    strcpy(s, name); s[len] = '='; strcpy(s + len + 1, value);
    if (i < 0) {
        while (environ && environ[n]) n++;
        e = environ_is_ours ? realloc(environ, (n + 2) * sizeof *e) : malloc((n + 2) * sizeof *e);
        if (!e) { free(s); return -1; }
        if (!environ_is_ours && n) memcpy(e, environ, n * sizeof *e);
        environ = e; environ_is_ours = 1;
        e[i = n] = NULL; e[n + 1] = NULL;
    }
    environ[i] = s;                     /* the old string may still be in use: it stays */
    return 0;
}
int unsetenv(const char *name)
{
    size_t len = strlen(name);
    int i;
    if (!len || strchr(name, '=')) { errno = EINVAL; return -1; }
    while ((i = env_find(name, len)) >= 0)
        do environ[i] = environ[i + 1]; while (environ[i++]);
    return 0;
}

/* ---- calls that the core takes in its own way (docs/WASMGEN.md 2.11 in tinycc) ---- */
mode_t umask(mode_t m) { return fcntl(0, 1778, (int)m); }
pid_t getpgrp(void) { return fcntl(0, 1779, 0); }
int setpgid(pid_t p, pid_t g) { int v[2] = { p, g }; return fcntl(0, 1780, v); }
int link(const char *a, const char *b)
{
    char t[PATH_MAX + 8];
    if (snprintf(t, sizeof t, "\1hard:%s", a) >= (int)sizeof t) { errno = ENAMETOOLONG; return -1; }
    return symlink(t, b);
}
int vos_sigaction(int s, const struct sigaction *a, struct sigaction *o)
{
    struct sigaction b;
    if (a) { b = *a; b.sa_flags = b.sa_flags & ~SA_ONSTACK | SA_RESTART; }
    return (sigaction)(s, a ? &b : NULL, o);
}
static long now_ms(void) { struct timeval t; gettimeofday(&t, NULL); return t.tv_sec * 1000 + t.tv_usec / 1000; }
/* The core waits for one descriptor at a time: with several, ask each and sleep a little. */
int poll(struct pollfd *p, nfds_t n, int ms)
{
    long end = ms > 0 ? now_ms() + ms : 0;
    nfds_t i;
    for (;;) {
        int ready = 0, live = 0;
        for (i = 0; i < n; i++) if (p[i].fd >= 0) live++;
        for (i = 0; i < n; i++) {
            p[i].revents = 0;
            if (p[i].fd < 0) continue;
            /* the core answers for the keyboard of a terminal; its screen always takes output */
            if ((p[i].events & POLLOUT) && isatty(p[i].fd)) { p[i].revents = POLLOUT; ready++; continue; }
            int r = fcntl(p[i].fd, 1777, live == 1 ? ms : 0);
            if (r < 0) p[i].revents = POLLNVAL;
            else if (r > 0) p[i].revents = p[i].events & (POLLIN | POLLOUT);
            ready += p[i].revents != 0;
        }
        if (ready || ms == 0 || live == 1 || (ms > 0 && now_ms() >= end)) return ready;
        usleep(1000);
    }
}
int select(int n, fd_set *r, fd_set *w, fd_set *x, struct timeval *t)
{
    struct pollfd p[FD_SETSIZE];
    int i, k = 0, got = 0;
    if (n < 0 || n > FD_SETSIZE) { errno = EINVAL; return -1; }
    for (i = 0; i < n; i++) {
        int e = (r && FD_ISSET(i, r) ? POLLIN : 0) | (w && FD_ISSET(i, w) ? POLLOUT : 0);
        if (e) { p[k].fd = i; p[k++].events = e; }
    }
    poll(p, k, t ? (int)(t->tv_sec * 1000 + (t->tv_usec + 999) / 1000) : -1);
    for (i = 0; i < k; i++) if (p[i].revents & POLLNVAL) { errno = EBADF; return -1; }
    if (r) FD_ZERO(r);
    if (w) FD_ZERO(w);
    if (x) FD_ZERO(x);
    for (i = 0; i < k; i++) {
        if (p[i].revents & POLLIN) { FD_SET(p[i].fd, r); got++; }
        if (p[i].revents & POLLOUT) { FD_SET(p[i].fd, w); got++; }
    }
    return got;
}

/* ---- one user, root, as in the BusyBox port ---- */
static struct passwd root = { "root", "x", 0, 0, "root", "/root", "/bin/sh" };
struct passwd *getpwuid(uid_t u) { return u ? NULL : &root; }
struct passwd *getpwnam(const char *n) { return strcmp(n, "root") ? NULL : &root; }
gid_t getegid(void) { return getgid(); }
int chown(const char *p, uid_t u, gid_t g) { return access(p, F_OK); }
int lchown(const char *p, uid_t u, gid_t g) { struct stat s; return lstat(p, &s); }
int getpagesize(void) { return 4096; }
int uname(struct utsname *u)
{
    strcpy(u->sysname, "vos"); strcpy(u->nodename, "vos"); strcpy(u->release, "0");
    strcpy(u->version, "0"); strcpy(u->machine, "wasm32");
    return 0;
}

void explicit_bzero(void *p, size_t n) { memset(p, 0, n); }
int getrlimit(int r, struct rlimit *l) { l->rlim_cur = l->rlim_max = RLIM_INFINITY; return 0; }
int setrlimit(int r, const struct rlimit *l) { return 0; }
/* the clocks of a browser: performance.now() goes in steps of up to 100 us */
int clock_getres(clockid_t c, struct timespec *t)
{
    if (c != CLOCK_REALTIME && c != CLOCK_MONOTONIC) { errno = EINVAL; return -1; }
    if (t) { t->tv_sec = 0; t->tv_nsec = 100000; }
    return 0;
}
int system(const char *cmd)
{
    char *argv[] = { "sh", "-c", (char *)cmd, NULL };
    int st;
    pid_t p;
    if (!cmd) return 1;
    fflush(NULL);
    if (!(p = fork())) { execve("/bin/sh", argv, environ); _exit(127); }
    return p < 0 || waitpid(p, &st, 0) < 0 ? -1 : st;
}

/* ---- one locale: C.UTF-8 ---- */
char *setlocale(int category, const char *name)
{
    if (category < 0 || category > LC_ALL) return NULL;
    if (!name || !*name || !strcmp(name, "C") || !strcmp(name, "POSIX") || !strcmp(name, "C.UTF-8")) return "C.UTF-8";
    return NULL;
}
struct lconv *localeconv(void)
{
    static struct lconv c = { ".", "", "", "", "", "", "", "", "", "",
        CHAR_MAX, CHAR_MAX, CHAR_MAX, CHAR_MAX, CHAR_MAX, CHAR_MAX, CHAR_MAX, CHAR_MAX };
    return &c;
}
int strcoll(const char *a, const char *b) { return strcmp(a, b); }
size_t strxfrm(char *d, const char *s, size_t n) { size_t l = strlen(s); if (l < n) strcpy(d, s); return l; }
int wcscoll(const wchar_t *a, const wchar_t *b) { return wcscmp(a, b); }
size_t wcsxfrm(wchar_t *d, const wchar_t *s, size_t n) { size_t l = wcslen(s); if (l < n) wcscpy(d, s); return l; }
long wcstol(const wchar_t *s, wchar_t **end, int base)
{
    char b[80], *e;                     /* the digits are ASCII: a longer number overflows long anyway */
    size_t i;
    long v;
    for (i = 0; i < sizeof b - 1 && s[i] > 0 && s[i] < 128; i++) b[i] = s[i];
    b[i] = 0;
    v = strtol(b, &e, base);
    if (end) *end = (wchar_t *)s + (e - b);
    return v;
}
