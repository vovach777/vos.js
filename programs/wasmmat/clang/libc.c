/* What wasmmat.c needs of a C library when clang builds it for wasm32.  The module has no system under it: the
   host gives the bytes of the ELF and takes the bytes of the result and of a message (src/wasmmat-wasm.js).
   Every conversion runs in a new instance, so memory is only ever taken. */
#include <errno.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define HOST(name) __attribute__((import_module("host"), import_name(#name))) name
int HOST(elf_size)(void);
void HOST(elf_read)(void *to, size_t n);        /* all of it: wasmmat.c reads the file once */
void HOST(write_out)(const void *p, size_t n);
void HOST(write_err)(const void *p, size_t n);
_Noreturn void HOST(quit)(int status);

/* ---------------------------------------------------------------- memory */

typedef struct { size_t size, pad[3]; } Head;   /* before each block; blocks are aligned to 16 */
extern uint8_t __heap_base;
static uintptr_t top;

static int reach(uintptr_t at, size_t n)          /* the memory goes on for n bytes after at */
{
    uintptr_t have = __builtin_wasm_memory_size(0);
    size_t more;
    if (n > UINT32_MAX - 16 - at) return 0;
    if (at + n <= have << 16 || have == 65536) return 1;
    more = ((at + n - (have << 16)) >> 16) + 1;
    return __builtin_wasm_memory_grow(0, more + 64) != SIZE_MAX || __builtin_wasm_memory_grow(0, more) != SIZE_MAX;
}
void *malloc(size_t n)
{
    uintptr_t at = top ? top : ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
    if (n > UINT32_MAX - 15) return NULL;
    n = (n + 15) & ~(size_t)15;
    if (n > UINT32_MAX - sizeof(Head) || !reach(at, sizeof(Head) + n)) return NULL;
    top = at + sizeof(Head) + n;
    ((Head *)at)->size = n;
    return (Head *)at + 1;
}
/* Only the last block is really given back */
void free(void *p)
{
    uintptr_t at = (uintptr_t)p;
    if (p && at + ((Head *)p)[-1].size == top) top = at - sizeof(Head);
}
void *calloc(size_t count, size_t size)
{
    size_t n;
    void *p = __builtin_mul_overflow(count, size, &n) ? NULL : malloc(n);
    return p ? memset(p, 0, n) : NULL;
}
void *realloc(void *p, size_t n)
{
    size_t old = p ? ((Head *)p)[-1].size : 0;
    void *q;
    if (p && n <= old) return p;
    if (p && (uintptr_t)p + old == top) {       /* the last block grows in place */
        if (n > UINT32_MAX - 15) return NULL;
        n = (n + 15) & ~(size_t)15;
        if (!reach((uintptr_t)p, n)) return NULL;
        top = (uintptr_t)p + n;
        ((Head *)p)[-1].size = n;
        return p;
    }
    q = malloc(n);
    if (q && p) memcpy(q, p, old);
    return q;
}

/* ---------------------------------------------------------------- strings */

void *memcpy(void *restrict to, const void *restrict from, size_t n) { return __builtin_memcpy(to, from, n); }
void *memset(void *p, int c, size_t n) { return __builtin_memset(p, c, n); }
int memcmp(const void *a, const void *b, size_t n)
{
    const uint8_t *x = a, *y = b;
    for (; n; n--, x++, y++) if (*x != *y) return *x - *y;
    return 0;
}
size_t strlen(const char *s) { const char *p = s; while (*p) p++; return p - s; }
int strcmp(const char *a, const char *b)
{
    while (*a && *a == *b) { a++; b++; }
    return (uint8_t)*a - (uint8_t)*b;
}
char *strcpy(char *to, const char *from) { return memcpy(to, from, strlen(from) + 1); }
char *strchr(const char *s, int c)
{
    for (; *s != (char)c; s++) if (!*s) return NULL;
    return (char *)s;
}
long long strtoll(const char *s, char **end, int base)          /* the digits of an option: no sign, no spaces */
{
    unsigned long long v = 0;
    while (*s >= '0' && *s <= '9') v = v * base + (*s++ - '0');
    if (end) *end = (char *)s;
    return v;
}

static void merge_sort(char *v, char *tmp, size_t n, size_t size, int (*cmp)(const void *, const void *))
{
    char *a = v, *b = v + n / 2 * size, *a_end = b, *b_end = v + n * size, *to = tmp;
    if (n < 2) return;
    merge_sort(a, tmp, n / 2, size, cmp);
    merge_sort(b, tmp, n - n / 2, size, cmp);
    while (a < a_end || b < b_end) {
        char **from = b == b_end || (a < a_end && cmp(a, b) <= 0) ? &a : &b;
        memcpy(to, *from, size);
        to += size; *from += size;
    }
    memcpy(v, tmp, n * size);
}
void qsort(void *v, size_t n, size_t size, int (*cmp)(const void *, const void *))
{
    char *tmp = malloc(n * size);
    if (!tmp) quit(1);
    merge_sort(v, tmp, n, size, cmp);
    free(tmp);
}

/* ---------------------------------------------------------------- files: the ELF, the result, messages */

struct FILE { int fd; };
static FILE in, out, err;
FILE *stderr = &err;
int errno;
char *strerror(int e) { (void)e; return "cannot open the file"; }
_Noreturn void exit(int status) { quit(status); }

FILE *fopen(const char *name, const char *mode) { (void)name; return *mode == 'r' ? &in : &out; }
int fclose(FILE *f) { (void)f; return 0; }
int fseek(FILE *f, long offset, int whence) { (void)f; (void)offset; (void)whence; return 0; }
long ftell(FILE *f) { (void)f; return elf_size(); }
size_t fread(void *p, size_t size, size_t n, FILE *f) { (void)f; elf_read(p, size * n); return n; }
size_t fwrite(const void *p, size_t size, size_t n, FILE *f)
{
    if (f == &out) write_out(p, size * n); else write_err(p, size * n);
    return n;
}
int fputc(int c, FILE *f) { char b = c; fwrite(&b, 1, 1, f); return c; }

/* %s %.*s %c %d %x %llu %llx, a width with or without zeros: all that wasmmat.c prints */
int vsnprintf(char *to, size_t cap, const char *fmt, va_list ap)
{
    size_t n = 0;
#define PUT(c) do { char ch = (c); if (n + 1 < cap) to[n] = ch; n++; } while (0)
    for (; *fmt; fmt++) {
        char fill = ' ', digits[24];
        int width = 0, precision = -1, wide = 0, minus = 0, base, k = 0;
        unsigned long long v;
        if (*fmt != '%') { PUT(*fmt); continue; }
        fmt++;
        if (*fmt == '0') fill = *fmt++;
        while (*fmt >= '0' && *fmt <= '9') width = width * 10 + *fmt++ - '0';
        if (*fmt == '.' && fmt[1] == '*') { precision = va_arg(ap, int); fmt += 2; }
        while (*fmt == 'l') { wide++; fmt++; }
        if (*fmt == 'c') { PUT(va_arg(ap, int)); continue; }
        if (*fmt == 's') {
            const char *s = va_arg(ap, const char *);
            for (; precision ? *s != 0 : 0; s++, precision--) PUT(*s);
            continue;
        }
        if (*fmt != 'd' && *fmt != 'u' && *fmt != 'x') { PUT(*fmt); continue; }
        base = *fmt == 'x' ? 16 : 10;
        if (*fmt == 'd') {
            long long x = wide ? va_arg(ap, long long) : va_arg(ap, int);
            minus = x < 0;
            v = minus ? -(unsigned long long)x : (unsigned long long)x;
        } else v = wide ? va_arg(ap, unsigned long long) : va_arg(ap, unsigned);
        do digits[k++] = "0123456789abcdef"[v % base]; while (v /= base);
        if (minus) digits[k++] = '-';
        while (k < width && k < (int)sizeof digits) digits[k++] = fill;
        while (k) PUT(digits[--k]);
    }
    if (cap) to[n < cap ? n : cap - 1] = 0;
    return n;
#undef PUT
}
int sprintf(char *to, const char *fmt, ...)
{
    va_list ap;
    int n;
    va_start(ap, fmt);
    n = vsnprintf(to, 256, fmt, ap);            /* the buffers of wasmmat.c are smaller and measured */
    va_end(ap);
    return n;
}
int vfprintf(FILE *f, const char *fmt, va_list ap)
{
    va_list again;
    int n;
    char *t;
    va_copy(again, ap);
    n = vsnprintf(NULL, 0, fmt, again);
    va_end(again);
    t = malloc(n + 1);
    if (!t) quit(1);
    vsnprintf(t, n + 1, fmt, ap);
    fwrite(t, 1, n, f);
    free(t);
    return n;
}
int fprintf(FILE *f, const char *fmt, ...)
{
    va_list ap;
    int n;
    va_start(ap, fmt);
    n = vfprintf(f, fmt, ap);
    va_end(ap);
    return n;
}

/* ---------------------------------------------------------------- the entry */

int main(int argc, char **argv);
__attribute__((export_name("materialize"))) int materialize_elf(int copy_stack, int yield_loops, int stack_size, int optimize)
{
    char loops[16], stack[16], *argv[10] = { "wasmmat", "in.elf", "-o", "out.wasm" };
    int argc = 4;
    if (optimize) argv[argc++] = "-O1";
    if (copy_stack) argv[argc++] = "--copy-stack";
    if (yield_loops) { sprintf(loops, "%d", yield_loops); argv[argc++] = "--yield-loops"; argv[argc++] = loops; }
    if (stack_size) { sprintf(stack, "%d", stack_size); argv[argc++] = "--stack"; argv[argc++] = stack; }
    return main(argc, argv);
}
