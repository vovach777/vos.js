/* wasmmat: an ELF of py-tcc (EM_PYGEN, the IR of py-gen.c as text) becomes a WebAssembly module.

   The twin of tools/wasmmat.py of vovach777/tinycc (branch wasm) in C: the same ELF with the same options gives
   the same bytes, the section `wasmgen` included, and the same messages for the programs that are refused.
   Compiled by py-tcc and materialized, it is itself such a module, and then writes its own bytes again.
   For the page clang builds it (clang/build.sh): there long, size_t and pointers have 4 bytes.

       wasmmat prog.elf -o prog.wasm [-O1] [--stack N] [--copy-stack] [--yield-loops N]

   Names are those of wasmmat.py, so that a change there is easy to repeat here; what the code means is in
   docs/WASMGEN.md of tinycc.  The heap of the wasm C library is 64 MB, so the instructions of only one function
   are in memory at a time: each pass reads the text of the function again. */
#include <errno.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "unicode.h"

/* ---------------------------------------------------------------- wasm encoding */

enum {
    I32 = 0x7F, I64 = 0x7E, F64 = 0x7C, VOID = 0x40, FUNCREF = 0x70, UNREACHABLE = 0x00, BLOCK = 0x02, LOOP = 0x03,
    IF = 0x04, ELSE = 0x05, END = 0x0B, BR = 0x0C, BR_IF = 0x0D, BR_TABLE = 0x0E, RETURN = 0x0F, CALL = 0x10,
    DROP = 0x1A, LOCAL_GET = 0x20, LOCAL_SET = 0x21, LOCAL_TEE = 0x22, GLOBAL_GET = 0x23, GLOBAL_SET = 0x24, I64_LOAD = 0x29,
    F32_LOAD = 0x2A, F64_LOAD = 0x2B, I64_LOAD8_S = 0x30, I64_LOAD8_U = 0x31, I64_LOAD16_S = 0x32,
    I64_LOAD16_U = 0x33, I64_LOAD32_S = 0x34, I64_LOAD32_U = 0x35, I64_STORE = 0x37, F32_STORE = 0x38,
    F64_STORE = 0x39, I64_STORE8 = 0x3C, I64_STORE16 = 0x3D, I64_STORE32 = 0x3E, I32_CONST = 0x41, I64_CONST = 0x42,
    F64_CONST = 0x44, I64_EQZ = 0x50, I64_EQ = 0x51, I64_NE = 0x52, I64_LT_S = 0x53, I64_LT_U = 0x54, I64_GT_S = 0x55,
    I64_GT_U = 0x56, I64_LE_S = 0x57, I64_LE_U = 0x58, I64_GE_S = 0x59, I64_GE_U = 0x5A, F32_EQ = 0x5B, F32_NE = 0x5C,
    F32_LT = 0x5D, F32_GT = 0x5E, F32_LE = 0x5F, F32_GE = 0x60, F64_EQ = 0x61, F64_NE = 0x62, F64_LT = 0x63,
    F64_GT = 0x64, F64_LE = 0x65, F64_GE = 0x66, I32_EQZ = 0x45, I32_AND = 0x71, I64_ADD = 0x7C, I64_SUB = 0x7D,
    I64_MUL = 0x7E, I64_DIV_S = 0x7F, I64_DIV_U = 0x80, I64_REM_S = 0x81, I64_REM_U = 0x82, I64_AND = 0x83,
    I64_OR = 0x84, I64_XOR = 0x85, I64_SHL = 0x86, I64_SHR_S = 0x87, I64_SHR_U = 0x88, F32_ADD = 0x92, F32_SUB = 0x93,
    F32_MUL = 0x94, F32_DIV = 0x95, F64_NEG = 0x9A, F64_ADD = 0xA0, F64_SUB = 0xA1, F64_MUL = 0xA2, F64_DIV = 0xA3,
    I32_WRAP_I64 = 0xA7, I64_EXTEND_I32_U = 0xAD, I64_TRUNC_F64_S = 0xB0, I64_TRUNC_F64_U = 0xB1,
    F32_CONVERT_I64_S = 0xB4, F32_CONVERT_I64_U = 0xB5, F32_DEMOTE_F64 = 0xB6, F64_CONVERT_I64_S = 0xB9,
    F64_CONVERT_I64_U = 0xBA, F64_PROMOTE_F32 = 0xBB, I64_REINTERPRET_F64 = 0xBD, F64_REINTERPRET_I64 = 0xBF,
    I64_EXTEND8_S = 0xC2, I64_EXTEND16_S = 0xC3, I64_EXTEND32_S = 0xC4
};

enum {
    G_SP, G_SL,
    G_LJ,                       /* pending longjmp: address of the jmp_buf, or 0 */
    G_LJV,                      /* the value passed to longjmp */
    G_VLA_SEQ,                  /* monotonically increasing VLA record id */
    /* --copy-stack: the address of the next shadow frame, the resume cursor, the saved top, the pending-unwind flag */
    G_CS_TOP, G_CS_CUR, G_CS_SAVED_TOP, G_CS_SUSP,
    G_LOOP_BUDGET               /* --yield-loops N: loop back edges left before the host is asked to yield */
};

#define EM_PYGEN 0x5059
#define SHF_ALLOC 2
#define SHF_EXECINSTR 4
#define STACK_SIZE (1 << 20)    /* 1 MiB of frames */
#define CS_SIZE (1 << 20)       /* --copy-stack: shadow frames above the C stack */
#define STACK_RESERVE (1 << 16) /* kept for malloc/free below a large frame */
#define FRAME_LIMIT 256
#define PAGE 65536
#define NONE (-1)

typedef struct { const char *p; int n; } Str;

static const char *elf_name;

static _Noreturn void fail(const char *fmt, ...)
{
    va_list ap;
    fprintf(stderr, "wasmmat: %s: ", elf_name);
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(1);
}

/* ---------------------------------------------------------------- memory */

static void *check(void *p) { if (!p) fail("out of memory"); return p; }
static void *xmalloc(size_t n) { return check(malloc(n ? n : 1)); }

/* Room for one more element of an array; it grows by a half */
#define PUSH(a) (*(__typeof__(a.v))grow((void **)&a.v, &a.n, &a.cap, sizeof *a.v))
#define ARRAY(T) struct { T *v; int n, cap; }
static void *grow(void **v, int *n, int *cap, size_t size)
{
    if (*n == *cap) {
        *cap = *cap ? *cap + *cap / 2 : 16;
        *v = check(realloc(*v, *cap * size));
    }
    return (char *)*v + size * (*n)++;
}

/* What lives as long as one function is compiled: zeroed pieces of blocks that the next function takes again */
typedef struct Block { struct Block *next; size_t cap, n; } Block;
static Block *arena, *arena_at;
static void arena_reset(void) { arena_at = arena; if (arena) arena->n = 0; }
static void *anew(size_t count, size_t size)
{
    size_t n = (count * size + 15) & ~(size_t)15;
    void *p;
    while (!arena_at || arena_at->n + n > arena_at->cap) {
        if (arena_at && arena_at->next) { arena_at = arena_at->next; arena_at->n = 0; continue; }
        Block *b = xmalloc(32 + (n > 65536 ? n : 65536));
        b->next = NULL; b->n = 0; b->cap = n > 65536 ? n : 65536;
        if (arena_at) arena_at->next = b; else arena = b;
        arena_at = b;
    }
    p = (char *)arena_at + 32 + arena_at->n;
    arena_at->n += n;
    return memset(p, 0, n);
}
#define ANEW(T, count) ((T *)anew(count, sizeof(T)))
typedef struct { Block *at; size_t n; } Mark;   /* what was taken after mark() is given back by release() */
static Mark mark(void) { Mark x; x.at = arena_at; x.n = arena_at ? arena_at->n : 0; return x; }
static void release(Mark x)
{
    if (x.at) { arena_at = x.at; arena_at->n = x.n; }
    else arena_reset();
}

/* ---------------------------------------------------------------- bytes */

typedef struct { uint8_t *b; size_t n, cap; int paged; } Code;
static Code *c;                 /* where the encoders below write */

/* The code section is most of the module, and a growing array would need twice its size: it is kept in pieces, and
   so is the code of one long function */
typedef struct Piece { struct Piece *next; size_t n; uint8_t b[1 << 18]; } Piece;
typedef struct { Piece *first, *last; uint64_t size; } Pieces;
static Pieces paged;            /* what the encoders wrote to a Code that is paged, up to what is in it now */
static void keep(Pieces *to, const void *p, size_t n)
{
    to->size += n;
    while (n) {
        size_t k;
        if (!to->last || to->last->n == sizeof to->last->b) {
            Piece *x = xmalloc(sizeof *x);
            x->next = NULL; x->n = 0;
            if (to->last) to->last->next = x; else to->first = x;
            to->last = x;
        }
        k = sizeof to->last->b - to->last->n;
        if (k > n) k = n;
        memcpy(to->last->b + to->last->n, p, k);
        to->last->n += k;
        p = (const char *)p + k;
        n -= k;
    }
}

static void room(size_t k)
{
    if (c->n + k <= c->cap) return;
    if (c->paged && c->n >= 65536) {            /* the end stays: get() and address() may take it back */
        keep(&paged, c->b, c->n - 64);
        memcpy(c->b, c->b + c->n - 64, 64);
        c->n = 64;
    }
    if (c->n + k <= c->cap) return;
    c->cap = c->n + k + c->cap / 2 + 256;
    c->b = check(realloc(c->b, c->cap));
}
static void op(int a) { if (c->n == c->cap) room(1); c->b[c->n++] = a; }
static void op2(int a, int b) { op(a); op(b); }
static void bytes(const void *p, size_t n) { room(n); if (n) memcpy(c->b + c->n, p, n); c->n += n; }
static void u(uint64_t v)
{
    while (v > 0x7F) { op((v & 0x7F) | 0x80); v >>= 7; }
    op(v);
}
static void s(int64_t v)
{
    while (v < -64 || v > 63) { op((v & 0x7F) | 0x80); v = v < 0 ? ~(~v >> 7) : v >> 7; }
    op(v & 0x7F);
}
static void i32c(int64_t v) { op(I32_CONST); s((int32_t)(uint32_t)v); }
static void i64c(int64_t v) { op(I64_CONST); s(v); }
static void f64bits(uint64_t v) { int i; op(F64_CONST); for (i = 0; i < 64; i += 8) op(v >> i & 0xFF); }
static void f64c(double x) { uint64_t v; memcpy(&v, &x, 8); f64bits(v); }

/* -O1: a value that is read right after it is written stays on the stack */
static struct {
    int on;
    uint64_t from, to;                          /* the last local.set; places are counted from the start of the code */
    int local, ndying, dying[2];                /* dying: locals whose last read is in this instruction */
    uint64_t flag;                              /* the end of the last i64.extend_i32_u of a comparison */
    uint64_t plus_from, plus_to;                /* the last `i64.const plus; i64.add` */
    uint32_t plus;
} last;
#define HERE (paged.size + c->n)
static void last_reset(int on) { memset(&last, 0, sizeof last); last.on = on; }
static void get(int i)
{
    if (last.on && last.to == HERE && last.local == i && last.to) {
        int k = 0;
        while (k < last.ndying && last.dying[k] != i) k++;
        if (k < last.ndying) c->n -= last.to - last.from;
        else c->b[c->n - (last.to - last.from)] = LOCAL_TEE;
        last.to = 0;
        return;
    }
    op(LOCAL_GET); u(i);
}
static void set(int i)
{
    last.from = HERE; last.local = i;
    op(LOCAL_SET); u(i);
    last.to = HERE;
}
static int test(void)                           /* the i64 on the stack as a condition; 1 if `if` takes it when it is not 0 */
{
    if (last.on && last.flag == HERE && last.flag) { c->n--; last.flag = 0; return 1; }
    op(I64_EQZ);
    return 0;
}
static void gget(int i) { op(GLOBAL_GET); u(i); }
static void gset(int i) { op(GLOBAL_SET); u(i); }
static void mem(int o, int align, uint64_t offset) { op(o); u(align); u(offset); }
static void str(Str x) { u(x.n); bytes(x.p, x.n); }
static void text(const char *x) { bytes(x, strlen(x)); }
static void textf(const char *fmt, ...)
{
    char t[64];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(t, sizeof t, fmt, ap);
    va_end(ap);
    text(t);
}

/* ---------------------------------------------------------------- strings */

static Str cstr(const char *p) { Str r; r.p = p; r.n = strlen(p); return r; }
static Str sub(Str x, int from, int to) { Str r; r.p = x.p + from; r.n = to - from; return r; }
static int same(Str a, Str b) { return a.n == b.n && !memcmp(a.p, b.p, a.n); }
static int is(Str a, const char *b)
{
    int i;
    for (i = 0; i < a.n; i++) if (a.p[i] != b[i] || !b[i]) return 0;
    return !b[i];
}
static int starts(Str a, const char *b)
{
    int i;
    for (i = 0; b[i]; i++) if (i >= a.n || a.p[i] != b[i]) return 0;
    return 1;
}
static int one_of(Str a, const char *const *list) { for (; *list; list++) if (is(a, *list)) return 1; return 0; }
static int find(Str a, int ch)
{
    const char *p = a.p, *stop = p + a.n;
    for (; p < stop; p++) if (*p == ch) return p - a.p;
    return NONE;
}
static int by_bytes(Str a, Str b)
{
    int r = memcmp(a.p, b.p, a.n < b.n ? a.n : b.n);
    return r ? r : a.n - b.n;
}

/* One character of UTF-8 at *i, or -1 when the bytes are none (the same strings as Python refuses) */
static int utf8_next(Str x, int *i)
{
    const uint8_t *p = (const uint8_t *)x.p + *i;
    int left = x.n - *i, n = p[0] < 0x80 ? 1 : p[0] >= 0xC2 && p[0] < 0xE0 ? 2 : p[0] >= 0xE0 && p[0] < 0xF0 ? 3
        : p[0] >= 0xF0 && p[0] < 0xF5 ? 4 : 0, k, ch;
    if (!n || n > left) return -1;
    ch = n == 1 ? p[0] : p[0] & (0x7F >> n);
    for (k = 1; k < n; k++) {
        if ((p[k] & 0xC0) != 0x80) return -1;
        ch = ch << 6 | (p[k] & 0x3F);
    }
    if ((n == 3 && (ch < 0x800 || (ch >= 0xD800 && ch < 0xE000))) || (n == 4 && (ch < 0x10000 || ch > 0x10FFFF))) return -1;
    *i += n;
    return ch;
}
static void check_utf8(Str x)
{
    int i = 0;
    uint64_t w;
    while (i < x.n) {
        if (x.n - i >= 8 && (memcpy(&w, x.p + i, 8), !(w & 0x8080808080808080))) i += 8;
        else if (!(x.p[i] & 0x80)) i++;
        else if (utf8_next(x, &i) < 0) fail("not UTF-8 at byte %d of the text", i);
    }
}

static int in_table(const unsigned *t, size_t n, int ch)
{
    int at = 0x80;
    size_t i;
    for (i = 0; i < n; i += 2) {
        at += t[i];
        if (ch < at) return 0;
        at += t[i + 1] + 1;
        if (ch < at) return 1;
    }
    return 0;
}
#define IN(table, ch) in_table(table, sizeof table / sizeof *table, ch)
static int letter(int ch) { return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_'; }
static int digit(int ch) { return ch >= '0' && ch <= '9'; }

static int is_identifier(Str x)
{
    int i = 0, ch;
    if (!x.n) return 0;
    ch = utf8_next(x, &i);
    if (ch < 0x80 ? !letter(ch) : !IN(id_start, ch)) return 0;
    while (i < x.n) {
        ch = utf8_next(x, &i);
        if (ch < 0x80 ? !letter(ch) && !digit(ch) : !IN(id_continue, ch)) return 0;
    }
    return 1;
}
/* v12, p3: names that pymat gives its own variables */
static int is_slot_name(Str x)
{
    int i = 1, ch;
    if (x.n < 2 || (x.p[0] != 'v' && x.p[0] != 'p')) return 0;
    while (i < x.n) {
        ch = utf8_next(x, &i);
        if (ch < 0x80 ? !digit(ch) : !IN(id_digit, ch)) return 0;
    }
    return 1;
}

/* The names that Python has already: wasmmat.py takes them from the Python that runs it (dir(builtins) and
   keyword.kwlist of 3.13), and a C function with such a name is exported as <name>__<address>. */
static const char *const names_bad[] = {
    "ArithmeticError", "AssertionError", "AttributeError", "BaseException", "BaseExceptionGroup", "BlockingIOError",
    "BrokenPipeError", "BufferError", "BytesWarning", "ChildProcessError", "ConnectionAbortedError",
    "ConnectionError", "ConnectionRefusedError", "ConnectionResetError", "DeprecationWarning", "EOFError",
    "Ellipsis", "EncodingWarning", "EnvironmentError", "Exception", "ExceptionGroup", "False", "FileExistsError",
    "FileNotFoundError", "FloatingPointError", "FutureWarning", "GeneratorExit", "IOError", "ImportError",
    "ImportWarning", "IndentationError", "IndexError", "InterruptedError", "IsADirectoryError", "KeyError",
    "KeyboardInterrupt", "LookupError", "M", "MemoryError", "ModuleNotFoundError", "NameError", "None",
    "NotADirectoryError", "NotImplemented", "NotImplementedError", "OSError", "OverflowError",
    "PendingDeprecationWarning", "PermissionError", "ProcessLookupError", "PythonFinalizationError",
    "RecursionError", "ReferenceError", "ResourceWarning", "RuntimeError", "RuntimeWarning", "StopAsyncIteration",
    "StopIteration", "SyntaxError", "SyntaxWarning", "SystemError", "SystemExit", "TabError", "TimeoutError",
    "True", "TypeError", "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError",
    "UnicodeTranslateError", "UnicodeWarning", "UserWarning", "ValueError", "Warning", "ZeroDivisionError", "abs",
    "aiter", "all", "and", "anext", "any", "as", "ascii", "assert", "async", "await", "bin", "bool", "break",
    "breakpoint", "bytearray", "bytes", "callable", "chr", "class", "classmethod", "compile", "complex", "continue",
    "copyright", "credits", "def", "del", "delattr", "dict", "dir", "divmod", "elif", "else", "enumerate", "eval",
    "except", "exec", "exit", "filter", "finally", "float", "for", "format", "from", "frozenset", "getattr",
    "global", "globals", "hasattr", "hash", "help", "hex", "id", "if", "import", "in", "input", "int", "is",
    "isinstance", "issubclass", "iter", "lambda", "len", "license", "list", "locals", "map", "max", "memoryview",
    "min", "next", "nonlocal", "not", "object", "oct", "open", "or", "ord", "pass", "pow", "print", "property",
    "quit", "raise", "range", "repr", "return", "reversed", "round", "set", "setattr", "slice", "sorted",
    "staticmethod", "str", "sum", "super", "sys", "try", "tuple", "type", "vars", "while", "with", "yield", "zip",
    NULL
};

/* A number of the IR as its low 64 bits */
static uint64_t num(Str x)
{
    uint64_t v = 0;
    int i = 0, neg = 0;
    if (x.n && (x.p[0] == '-' || x.p[0] == '+')) neg = x.p[i++] == '-';
    if (i == x.n) fail("bad number '%.*s'", x.n, x.p);
    for (; i < x.n; i++) {
        int d = x.p[i] - '0';
        if (d < 0 || d > 9) fail("bad number '%.*s'", x.n, x.p);
        v = v * 10 + d;
    }
    return neg ? -v : v;
}
static uint64_t hex(Str x)
{
    uint64_t v = 0;
    int i, ch;
    if (!x.n) fail("bad hexadecimal number");
    for (i = 0; i < x.n; i++) {
        ch = x.p[i];
        if (digit(ch)) ch -= '0';
        else if (ch >= 'a' && ch <= 'f') ch -= 'a' - 10;
        else if (ch >= 'A' && ch <= 'F') ch -= 'A' - 10;
        else fail("bad hexadecimal number '%.*s'", x.n, x.p);
        v = v << 4 | ch;
    }
    return v;
}

/* ---------------------------------------------------------------- the ELF */

typedef struct { Str name; uint32_t type, flags; uint64_t addr, off, size; } Section;
static struct { const uint8_t *data; uint64_t size, entry; Section *sections; int nsections; } elf;

static uint64_t le(uint64_t at, int n)
{
    uint64_t v = 0;
    if (at > elf.size || elf.size - at < (uint64_t)n) fail("the ELF file is cut short");
    while (n--) v = v << 8 | elf.data[at + n];
    return v;
}
static Str contents(const Section *x)
{
    Str r;
    if (x->off > elf.size || x->size > elf.size - x->off || x->size > INT32_MAX) fail("the ELF file is cut short");
    r.p = (const char *)elf.data + x->off;
    r.n = x->size;
    return r;
}
static void read_elf(void)
{
    uint64_t shoff, at;
    int i, shentsize, shstrndx;
    if (elf.size < 64 || memcmp(elf.data, "\177ELF\2\1", 6)) fail("not a little-endian ELF64 file");
    if (le(18, 2) != EM_PYGEN) fail("e_machine 0x%x is not pygen (0x%x)", (unsigned)le(18, 2), EM_PYGEN);
    elf.entry = le(24, 8);
    shoff = le(40, 8); shentsize = le(58, 2); elf.nsections = le(60, 2); shstrndx = le(62, 2);
    if (shstrndx >= elf.nsections) fail("the ELF file has no names of sections");
    elf.sections = xmalloc(elf.nsections * sizeof(Section));
    for (i = 0; i < elf.nsections; i++) {
        Section *x = elf.sections + i;
        at = shoff + (uint64_t)i * shentsize;
        x->name.n = le(at, 4); x->type = le(at + 4, 4); x->flags = le(at + 8, 8);
        x->addr = le(at + 16, 8); x->off = le(at + 24, 8); x->size = le(at + 32, 8);
    }
    for (i = 0; i < elf.nsections; i++) {
        Str names = contents(elf.sections + shstrndx);
        int from = elf.sections[i].name.n, z = NONE;
        if (from >= 0 && from < names.n) z = find(sub(names, from, names.n), 0);
        if (z < 0) fail("bad name of section %d", i);
        elf.sections[i].name = sub(names, from, from + z);
    }
}

/* ---------------------------------------------------------------- the IR */

enum Type { T_NONE, T_I8, T_U8, T_I16, T_U16, T_I32, T_U32, T_I64, T_U64, T_F32, T_F64, T_VOID, T_BLOCK, T_OTHER };
static const char *const type_names[] = { "", "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "f32", "f64", "void" };
#define IS_FLOAT(t) ((t) == T_F32 || (t) == T_F64)
#define IS_INT(t) ((t) >= T_I8 && (t) <= T_U64)
#define BITS(t) (8 << ((t) - T_I8) / 2)
#define SIGNED(t) (((t) - T_I8) % 2 == 0)
#define VOIDISH(t) ((t) == T_VOID || (t) == T_NONE)
#define INT_TYPE(width, sign) (T_I8 + 2 * ((width) == 8 ? 0 : (width) == 16 ? 1 : (width) == 32 ? 2 : 3) + !(sign))

enum Op {
    O_UNKNOWN, O_MOV, O_LD, O_ST, O_ADDR, O_COPY, O_CLAIM, O_VLASIZE, O_VLA, O_VASTART, O_ARG, O_CALL, O_RET, O_JMP, O_BNZ, O_BZ,
    O_ADD, O_SUB, O_MUL, O_DIV, O_UDIV, O_MOD, O_UMOD, O_AND, O_OR, O_XOR, O_SHL, O_SAR, O_SHR,
    O_EQ, O_NE, O_LT, O_LE, O_GT, O_GE, O_ULT, O_ULE, O_UGT, O_UGE, O_NEG, O_CVT, O_CVTSAT,
    O_SWITCH, O_SWDISP, O_ENDSWITCH, O_GOTO, O_NORETURN
};
static const char *const op_names[] = {
    "", "mov", "ld", "st", "addr", "copy", "claim", "vlasize", "vla", "vastart", "arg", "call", "ret", "jmp", "bnz", "bz",
    "add", "sub", "mul", "div", "udiv", "mod", "umod", "and", "or", "xor", "shl", "sar", "shr",
    "eq", "ne", "lt", "le", "gt", "ge", "ult", "ule", "ugt", "uge", "neg", "cvt", "cvtsat",
    ".switch", ".swdisp", ".endswitch", ".goto", ".noreturn"
};
#define IS_JUMP(o) ((o) == O_JMP || (o) == O_BNZ || (o) == O_BZ)
#define IS_MARKER(o) ((o) >= O_SWITCH)

/* An operand: r1, #5, #f:3ff0000000000000, $11940, sp, L-8, and [..] around a register, an address or a slot */
typedef struct {
    uint64_t v;                                 /* of f: the bits of the f64 */
    int at;                                     /* its text, or NONE */
    uint16_t n;
    char kind, mem, big;                        /* kind: r # f $ L s, or 0; big: a # of 1 << 63 and above */
} Arg;
typedef struct {
    uint8_t op, ty, ty2, nargs;                 /* ty2: the target of cvt */
    uint8_t vol, al;                            /* volatile; the alignment of a copy */
    int goal;                                   /* wasmopt: the index of the instruction that a jump reaches */
    int width, line;                            /* width: of `add.32`, or the bytes of `b24` */
    int at, n;                                  /* its text, from text_base on */
    uint64_t addr;
    Arg a[3];
} Insn;
static const char *text_base;                   /* the ELF */
static Str part(int at, int n) { Str r; r.p = text_base + at; r.n = n; return r; }
static Str arg_text(const Arg *a) { return part(a->at < 0 ? 0 : a->at, a->at < 0 ? 0 : a->n); }
static Str insn_text(const Insn *x) { return part(x->at, x->n); }

typedef struct { int off, ty; } Param;
typedef struct {
    Str name, pyname, file;
    uint64_t addr, text_addr;                   /* of .func and of the line after it */
    Str text;                                   /* up to .end */
    Param *params;
    int nparams, vararg, frame, need;           /* frame: what .end says; need: bytes of the frame of the IR, not rounded */
    int idx, tidx, result, nw;                  /* result: IR type, T_NONE for nothing; nw: wasm parameters */
    uint8_t *wparams;
    int res_vt;                                 /* wasm type of the result, or 0 */
    char bad_result;
} Func;

/* The function that is being read: its instructions, its calls and their arguments */
typedef struct { int insn, n, *args; } Call;    /* args: k -> instruction, NONE for a gap */
static ARRAY(Insn) body;
static ARRAY(Call) calls;
static ARRAY(int) vlas;                         /* slots with the address of a variable length array */

static int space(int ch) { return ch == ' ' || (ch >= 9 && ch <= 13) || (ch >= 28 && ch <= 31); }
static int visible(int ch) { return ch > 32 && ch < 127; }
/* str.strip() of Python */
static int wide_space(Str x, int i)             /* the length of a space beyond ASCII at i, or 0 */
{
    int from = i, ch = utf8_next(x, &i);
    return ch == 0x85 || ch == 0xA0 || ch == 0x1680 || (ch >= 0x2000 && ch <= 0x200A) || ch == 0x2028 || ch == 0x2029
        || ch == 0x202F || ch == 0x205F || ch == 0x3000 ? i - from : 0;
}
static Str strip(Str x)
{
    int k;
    if (x.n && visible(x.p[0]) && visible(x.p[x.n - 1])) return x;
    for (;;) {
        if (x.n && space(x.p[0])) k = 1;
        else if (!x.n || !(x.p[0] & 0x80) || !(k = wide_space(x, 0))) break;
        x.p += k; x.n -= k;
    }
    for (;;) {
        if (x.n && space(x.p[x.n - 1])) { x.n--; continue; }
        if (!x.n || !(x.p[x.n - 1] & 0x80)) break;
        k = x.n - 1;
        while (k > 0 && (x.p[k] & 0xC0) == 0x80) k--;
        if (!wide_space(x, k)) break;
        x.n = k;
    }
    return x;
}
static Str word(Str *rest)                      /* takes the next word off */
{
    Str x = strip(*rest);
    int i = 0;
    while (i < x.n && !space(x.p[i]) && !((x.p[i] & 0xC0) == 0xC0 && wide_space(x, i))) i++;
    *rest = sub(x, i, x.n);
    return sub(x, 0, i);
}
static Str first_word(Str *line)                /* up to the first space; the rest without it */
{
    int sp = find(*line, ' ');
    Str head = sub(*line, 0, sp < 0 ? line->n : sp);
    *line = sub(*line, sp < 0 ? line->n : sp + 1, line->n);
    return head;
}

static int type_of(Str x)
{
    int i;
    for (i = 0; i <= T_VOID; i++) if (is(x, type_names[i])) return i;
    return x.p[0] == 'b' ? T_BLOCK : T_OTHER;
}

/* The type of an instruction: what follows the first dot of its name */
static Str type_text(const Insn *x)
{
    Str rest = insn_text(x), head = first_word(&rest);
    int dot = head.n && head.p[0] == '.' ? NONE : find(head, '.');
    return dot < 0 ? sub(head, head.n, head.n) : sub(head, dot + 1, head.n);
}

static uint64_t float_bits(Str x)               /* the bits in hexadecimal, 8 digits for a float */
{
    uint64_t v = hex(x);
    if (x.n == 8) {
        uint32_t b = v;
        float y;
        double d;
        if ((b >> 23 & 0xFF) == 0xFF && b & 0x7FFFFF)           /* NaN: quiet, as the processor converts it */
            return (uint64_t)(b >> 31) << 63 | (uint64_t)0x7FF8 << 48 | (uint64_t)(b & 0x7FFFFF) << 29;
        memcpy(&y, &b, 4); d = y; memcpy(&v, &d, 8);
    }
    return v;
}
static Arg operand(Str x)
{
    Arg a;
    memset(&a, 0, sizeof a);
    a.at = x.p - text_base; a.n = x.n > 65535 ? 65535 : x.n;
    while (x.n && (x.p[0] == '[' || x.p[0] == ']')) { x = sub(x, 1, x.n); a.mem = 1; }
    while (x.n && (x.p[x.n - 1] == '[' || x.p[x.n - 1] == ']')) { x.n--; a.mem = 1; }
    if (!x.n) return a;
    a.kind = x.p[0];
    switch (a.kind) {
    case 'r': a.v = num(sub(x, 1, x.n)); if (a.v > 1000000) fail("register '%.*s'", x.n, x.p); break;
    case '#':
        if (starts(x, "#f:")) { a.kind = 'f'; a.v = float_bits(sub(x, 3, x.n)); }
        else { a.v = num(sub(x, 1, x.n)); a.big = x.n > 1 && x.p[1] != '-' && a.v >> 63; }
        break;
    case '$': a.v = hex(sub(x, 1, x.n)); break;
    case 'L': a.v = num(sub(x, 1, x.n)); break;
    case 's': if (is(x, "sp")) break;           /* fall through */
    default: a.kind = strchr("@_-", a.kind) ? a.kind : 0;
    }
    return a;
}

static int op_of(Str x)                         /* 0 when there is no such instruction */
{
    enum { N = sizeof op_names / sizeof *op_names };
    static uint8_t first[256], next[N];         /* a list for each first letter; op_names[0] is not a name */
    int i;
    if (!first['.'])
        for (i = N - 1; i > 0; i--) {
            uint8_t *list = first + (uint8_t)op_names[i][0];
            next[i] = *list; *list = i;
        }
    for (i = x.n ? first[(uint8_t)x.p[0]] : 0; i && !is(x, op_names[i]); i = next[i]) ;
    return i;
}

static void parse_insn(Str line, uint64_t addr, int src_line)
{
    Insn *x = &PUSH(body);
    Str rest = line, head = first_word(&rest), type;
    int dot, tags = 0;
    memset(x, 0, sizeof *x);
    x->at = line.p - text_base; x->n = line.n; x->addr = addr; x->line = src_line;
    dot = head.p[0] == '.' ? NONE : find(head, '.');
    type = dot < 0 ? sub(head, head.n, head.n) : sub(head, dot + 1, head.n);
    if (dot >= 0) head.n = dot;
    x->op = op_of(head);
    if (IS_MARKER(x->op) || !x->op) return;
    if (x->op == O_CVT || x->op == O_CVTSAT) {
        dot = find(type, '.');
        if (dot < 0) dot = type.n;
        x->ty = type_of(sub(type, 0, dot));
        x->ty2 = type_of(sub(type, dot < type.n ? dot + 1 : dot, type.n));
        if (!(IS_INT(x->ty) || IS_FLOAT(x->ty)) || !(IS_INT(x->ty2) || IS_FLOAT(x->ty2))) x->op = O_UNKNOWN;
    } else if (type.n && digit(type.p[0])) {
        x->width = num(type);
        if (x->width != 8 && x->width != 16 && x->width != 32 && x->width != 64) x->op = O_UNKNOWN;
        x->ty = T_OTHER;
    } else {
        x->ty = type_of(type);
        if (x->ty == T_BLOCK) x->width = num(sub(type, 1, type.n));
        else if (x->ty == T_OTHER) x->op = O_UNKNOWN;
    }
    while (rest.n && x->op) {
        int comma = find(rest, ',');
        Str one = strip(sub(rest, 0, comma < 0 ? rest.n : comma));
        rest = sub(rest, comma < 0 ? rest.n : comma + 1, rest.n);
        if (comma < 0 && is(one, "volatile")) { x->vol = 1; break; }
        if (x->nargs == 3) {                    /* the rest is about alignment */
            int al = one.n > 1 ? num(sub(one, 1, one.n)) : 1;
            if (tags++ == 1 && x->op == O_COPY) x->al = al < x->al ? al : x->al; else if (tags == 1) x->al = al;
            continue;
        }
        x->a[x->nargs++] = operand(one);
    }
    if (tags < 2) x->al = 1;
    /* what the code below takes for granted */
    {
        static const char need[] = { 0, 2, 2, 2, 2, 3, 0, 3, 3, 1, 2, 2, 0, 1, 1, 1, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
            3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2 };
        int memory = x->op == O_LD || x->op == O_ST;
        if (x->nargs < need[x->op] || (x->op >= O_ADD && x->op <= O_UGE && x->ty != T_OTHER && !IS_FLOAT(x->ty))
            || ((memory || x->op == O_MOV) && !IS_INT(x->ty) && !IS_FLOAT(x->ty))
            || (x->op == O_ARG && (x->a[0].kind != '#' || x->a[0].v > 100000))) x->op = O_UNKNOWN;
    }
}

/* The next line of the text at *pos; the zeros with which the linker aligns the text of an object file are skipped */
static int next_line(Str t, int *pos, Str *line, int *at, int *padded)
{
    const char *p, *stop;
    int i = *pos, end;
    *padded = i < t.n && !t.p[i];
    if (i > t.n) return 0;
    p = t.p + i; stop = t.p + t.n;
    while (p < stop && *p != '\n') p++;
    end = p - t.p;
    *pos = end + 1;
    while (i < end && !t.p[i]) i++;
    *at = i;
    *line = sub(t, i, end);
    return 1;
}

/* ---------------------------------------------------------------- the module */

typedef struct { Str name, cfunc, result; Str *params; int nparams, tidx; uint64_t addr; } Import;
typedef struct { int np, res; uint8_t *p; } Type;               /* res: wasm type or 0 */
typedef struct { Type t; int fidx, import; } Sig;               /* of indirect calls, without the target address */
typedef struct { int id, func, insn, block; Arg dst; Str name; } Site;    /* a call of setjmp */
typedef struct { uint64_t addr; Str name; } Cabi;               /* a function that the host gives */
typedef struct { Str file; int line; } Where;

static struct {
    int64_t stack_size;
    int copy_stack, yield_loops, opt;
    ARRAY(Func) funcs;
    int *by_addr;                               /* functions in the order of addresses */
    ARRAY(Cabi) cabi;
    ARRAY(Import) imports;
    ARRAY(Type) types;
    ARRAY(Sig) sigs;
    ARRAY(Site) sites;
    ARRAY(Where) where;
    int needs_vla, has_alloca, has_indirect, has_sj, has_alloc;
    int malloc_idx, free_idx, die_idx, yield_loop_idx, sj_enter_idx, sj_leave_idx, fidx_unknown_idx;
    uint8_t *no_yield;                          /* by function */
} m;

static int cmp_addr(const void *a, const void *b)
{
    uint64_t x = m.funcs.v[*(const int *)a].addr, y = m.funcs.v[*(const int *)b].addr;
    return x < y ? -1 : x > y;
}
static Func *func_at(uint64_t addr)
{
    int lo = 0, hi = m.funcs.n;
    while (lo < hi) {
        int mid = (lo + hi) / 2;
        Func *f = m.funcs.v + m.by_addr[mid];
        if (f->addr == addr) return f;
        if (f->addr < addr) lo = mid + 1; else hi = mid;
    }
    return NULL;
}
static const Cabi *cabi_at(uint64_t addr)
{
    int lo = 0, hi = m.cabi.n;
    while (lo < hi) {
        int mid = (lo + hi) / 2;
        if (m.cabi.v[mid].addr == addr) return m.cabi.v + mid;
        if (m.cabi.v[mid].addr < addr) lo = mid + 1; else hi = mid;
    }
    return NULL;
}
static int cabi_is(uint64_t addr, const char *name) { const Cabi *x = cabi_at(addr); return x && is(x->name, name); }
static int is_direct(const Insn *x) { return x->op == O_CALL && x->a[1].kind == '$'; }
static int is_alloca(const Insn *x) { return is_direct(x) && cabi_is(x->a[1].v, "alloca"); }
static int uses_vla(const Insn *x)
{
    return x->op == O_VLA || x->op == O_VLASIZE || (x->op == O_LD && x->a[0].kind == 's') || (x->op == O_ST && x->a[1].kind == 's');
}
static int valtype(int ty) { return IS_FLOAT(ty) ? F64 : I64; }
static int restype(int ty) { return VOIDISH(ty) ? 0 : valtype(ty); }

/* ---- reading functions */

static int max_reg, max_arg;                    /* of the function in body */

static void index_calls(void)                   /* the calls in body and their arguments */
{
    int i, k, from = 0;
    calls.n = 0;
    max_reg = max_arg = -1;
    for (i = 0; i < body.n; i++) {
        Insn *x = body.v + i;
        for (k = 0; k < x->nargs; k++) if (x->a[k].kind == 'r' && (int)x->a[k].v > max_reg) max_reg = x->a[k].v;
        if (x->op == O_ARG && (int)x->a[0].v > max_arg) max_arg = x->a[0].v;
        if (x->op != O_CALL) continue;
        {
            Call *call = &PUSH(calls);
            int j, n = 0;
            for (j = from; j < i; j++) if (body.v[j].op == O_ARG && (int)body.v[j].a[0].v >= n) n = body.v[j].a[0].v + 1;
            call->insn = i; call->n = n;
            call->args = ANEW(int, n);
            for (j = 0; j < n; j++) call->args[j] = NONE;
            for (j = from; j < i; j++) if (body.v[j].op == O_ARG) call->args[body.v[j].a[0].v] = j;
            x->width = calls.n - 1;
            from = i + 1;
        }
    }
}

typedef struct { int off, size; } Local;
typedef struct { Local *v; int n, cap; } Locals;
static Locals *locals_to;                       /* where the text puts the variables of the frame, or NULL */
typedef struct Opt Opt;
static Opt *opts;                               /* -O1: by function; the instructions between the passes */
static int load_packed(const Func *f);          /* 0: read the text */
static void load_body(const Func *f)
{
    Str line, head, rest;
    int pos = 0, at, padded, src_line = 0;
    arena_reset();
    body.n = vlas.n = 0;
    if (opts && load_packed(f)) { index_calls(); return; }
    while (next_line(f->text, &pos, &line, &at, &padded)) {
        line = strip(line);
        if (!line.n) continue;
        if (line.p[0] == '.') {
            rest = line;
            head = first_word(&rest);
            if (is(head, ".line")) { src_line = num(rest); continue; }
            if (is(head, ".vla")) { head = word(&rest); PUSH(vlas) = num(sub(head, 1, head.n)); continue; }
            if (is(head, ".local")) {
                if (locals_to) {
                    Local *x = &PUSH((*locals_to));
                    head = word(&rest);
                    x->off = num(sub(head, 1, head.n)); x->size = num(strip(rest));
                }
                continue;
            }
            if (is(head, ".param") || is(head, ".vararg") || is(head, ".file")) continue;
        }
        parse_insn(line, f->text_addr + at, src_line);
    }
    index_calls();
}

static int longest;                             /* function, in lines */
static void finish_func(Func *f, const char *end, int lines)
{
    f->text.n = end - f->text.p;
    if (lines > longest) longest = lines;
}
static void result_of(Func *f, Str ret)         /* from the types of its ret instructions */
{
    const Insn *x;
    body.n = 0;
    parse_insn(ret, 0, 0);
    x = body.v;
    if (x->op != O_RET || !x->ty) return;
    if (f->result && f->result != x->ty) f->bad_result = x->ty;
    else f->result = x->ty;
}

static void scan_text(const Section *sec)
{
    Str t = contents(sec), line, head;
    int pos = 0, at, padded, lines = 0;
    Func *f = NULL;
    check_utf8(t);
    while (next_line(t, &pos, &line, &at, &padded)) {
        if (padded && (f || (line.n && !starts(line, ".func "))))
            fail("padding inside a function at 0x%llx", (unsigned long long)(sec->addr + at));
        line = strip(line);
        if (!line.n) continue;
        if (line.n < 2 || line.p[0] != '.' || line.p[1] != 'l') lines++;      /* .line and .local are the frequent ones */
        if (line.p[0] != '.' && f) {
            if (line.p[0] == 'r') result_of(f, line);
            continue;
        }
        head = first_word(&line);
        if (is(head, ".func")) {
            if (f) finish_func(f, t.p + at, lines);
            lines = 0;
            f = &PUSH(m.funcs);
            memset(f, 0, sizeof *f);
            f->name = word(&line);
            f->addr = sec->addr + at;
            f->text.p = t.p + (pos < t.n ? pos : t.n);
            f->text_addr = sec->addr + pos;
        } else if (!f) fail("IR outside a function at 0x%llx", (unsigned long long)(sec->addr + at));
        else if (is(head, ".param")) {
            Str slot = word(&line);
            Param *p;
            f->params = check(realloc(f->params, (f->nparams + 1) * sizeof(Param)));
            p = f->params + f->nparams++;
            p->off = num(sub(slot, 1, slot.n));
            p->ty = type_of(strip(line));
            if (!IS_INT(p->ty) && !IS_FLOAT(p->ty)) fail("%.*s: a parameter of an unknown type", f->name.n, f->name.p);
            if (-p->off > f->need) f->need = -p->off;
        } else if (is(head, ".vararg")) f->vararg = 1;
        else if (is(head, ".file")) { if (!f->file.n) f->file = line; }
        else if (is(head, ".local")) {
            Str slot = word(&line);
            int off = num(sub(slot, 1, slot.n)), size = num(strip(line));
            if (off < 0) off = -off; else off += size;
            if (off > f->need) f->need = off;
        } else if (is(head, ".end")) {
            int frame = num(strip(line));
            f->frame = frame;
            if (frame > f->need) f->need = frame;
            finish_func(f, t.p + at, lines);
            f = NULL;
        }
    }
    if (f) finish_func(f, t.p + t.n, lines);
}

/* ---- the names of the exports, the same as pymat gives */

static uint32_t hash(Str x) { uint32_t h = 2166136261u; int i; for (i = 0; i < x.n; i++) h = (h ^ (uint8_t)x.p[i]) * 16777619u; return h; }

static void name_functions(void)
{
    unsigned cap = 64, h;
    int i, *table;
    while (cap < 2u * m.funcs.n) cap *= 2;
    table = xmalloc(cap * sizeof *table);
    for (h = 0; h < cap; h++) table[h] = NONE;
    for (i = 0; i < m.funcs.n; i++) {
        Func *f = m.funcs.v + i;
        Str n = is_identifier(f->name) ? f->name : cstr("f");
        for (h = hash(n); table[h % cap] >= 0 && !same(m.funcs.v[table[h % cap]].pyname, n); h++) {}
        if (table[h % cap] >= 0 || n.p[0] == '_' || one_of(n, names_bad) || is_slot_name(n)) {
            char *p = xmalloc(n.n + 20);
            memcpy(p, n.p, n.n);
            sprintf(p + n.n, "__%llx", (unsigned long long)f->addr);
            n = cstr(p);
            for (h = hash(n); table[h % cap] >= 0 && !same(m.funcs.v[table[h % cap]].pyname, n); h++) {}
        }
        f->pyname = n;
        table[h % cap] = i;
    }
    free(table);
}
static int defined(const char *name)
{
    int i;
    for (i = 0; i < m.funcs.n; i++) if (is(m.funcs.v[i].pyname, name)) return 1;
    return 0;
}

/* ---- imports */

static int intern_type(int np, const uint8_t *p, int res)
{
    int i;
    Type *t;
    for (i = 0; i < m.types.n; i++) {
        t = m.types.v + i;
        if (t->np == np && t->res == res && !memcmp(t->p, p, np)) return i;
    }
    t = &PUSH(m.types);
    t->np = np; t->res = res; t->p = xmalloc(np);
    memcpy(t->p, p, np);
    return i;
}
static int intern_target(const Sig *sig)        /* the type of a call through a pointer: the address first */
{
    uint8_t p[sig->t.np + 1];
    p[0] = I64;
    memcpy(p + 1, sig->t.p, sig->t.np);
    return intern_type(sig->t.np + 1, p, sig->t.res);
}

/* An import whose name says nothing new; params: "i64 u64" */
static int add_named(const char *name, const char *cfunc, const char *params, const char *result, int tidx)
{
    Import *x = &PUSH(m.imports);
    Str rest = cstr(params);
    memset(x, 0, sizeof *x);
    x->name = cstr(name); x->cfunc = cstr(cfunc); x->result = cstr(result); x->tidx = tidx;
    while (rest.n) {
        x->params = check(realloc(x->params, (x->nparams + 1) * sizeof(Str)));
        x->params[x->nparams++] = word(&rest);
    }
    return m.imports.n - 1;
}
/* The second shape of a function gets the suffix $1, and so on */
static Str import_name(Str cfunc)
{
    int i, n = 0;
    char *p;
    for (i = 0; i < m.imports.n; i++) n += same(m.imports.v[i].cfunc, cfunc);
    if (!n) return cfunc;
    p = xmalloc(cfunc.n + 14);
    memcpy(p, cfunc.p, cfunc.n);
    sprintf(p + cfunc.n, "$%d", n);
    return cstr(p);
}

/* The import for a call site: its wasm type is exactly the type of the site */
static int find_import(const Insn *x, const Call *call)
{
    int i, k;
    for (i = 0; i < m.imports.n; i++) {
        const Import *im = m.imports.v + i;
        if (im->addr != x->a[1].v || im->nparams != call->n || !same(im->result, type_text(x))) continue;
        for (k = 0; k < call->n && same(im->params[k], type_text(body.v + call->args[k])); k++) {}
        if (k == call->n) return i;
    }
    return NONE;
}
static void collect_import(const Func *f, const Insn *x, const Call *call, Str name)
{
    int k, gap = 0;
    for (k = 0; k < call->n; k++) gap |= call->args[k] < 0;
    if (gap) {
        fprintf(stderr, "wasmmat: %s: %.*s: call to LibPy C function %.*s at 0x%llx has non-contiguous arguments [", elf_name,
            f->name.n, f->name.p, name.n, name.p, (unsigned long long)x->addr);
        for (gap = k = 0; k < call->n; k++) if (call->args[k] >= 0) fprintf(stderr, "%s%d", gap++ ? ", " : "", k);
        fprintf(stderr, "]\n");
        exit(1);
    }
    if (find_import(x, call) < 0) {
        uint8_t p[call->n + 1];
        Import im;
        memset(&im, 0, sizeof im);
        im.name = import_name(name); im.cfunc = name; im.result = type_text(x); im.addr = x->a[1].v;
        im.nparams = call->n; im.params = xmalloc(call->n * sizeof(Str));
        for (k = 0; k < call->n; k++) {
            im.params[k] = type_text(body.v + call->args[k]);
            p[k] = valtype(body.v[call->args[k]].ty);
        }
        im.tidx = intern_type(call->n, p, restype(x->ty));
        PUSH(m.imports) = im;
    }
}

static int find_sig(const Insn *x, const Call *call, int add)
{
    uint8_t p[call->n + 1];
    int i, k, n = 0;
    Sig *sig;
    for (k = 0; k < call->n; k++) if (call->args[k] >= 0) p[n++] = valtype(body.v[call->args[k]].ty);
    for (i = 0; i < m.sigs.n; i++) {
        sig = m.sigs.v + i;
        if (sig->t.np == n && sig->t.res == restype(x->ty) && !memcmp(sig->t.p, p, n)) return i;
    }
    if (!add) return NONE;
    sig = &PUSH(m.sigs);
    sig->t.np = n; sig->t.res = restype(x->ty); sig->t.p = xmalloc(n);
    memcpy(sig->t.p, p, n);
    return i;
}

static const char *const setjmp_names[] = { "setjmp", "_setjmp", "sigsetjmp", "__sigsetjmp", NULL };
/* Reads all the functions: what the module needs, and an import for each shape of a call to the host */
static void collect(void)
{
        static const char *const longjmp_names[] = { "longjmp", "_longjmp", "siglongjmp", "__siglongjmp", NULL };
    static const uint8_t i64s[4] = { I64, I64, I64, I64 };
    int i, j, k, has_malloc, has_free, host_malloc = NONE, host_free = NONE;
    if (longest >= body.cap) {                  /* at once: an array that grows takes more than twice its size */
        body.cap = longest + 1;
        body.v = check(realloc(body.v, body.cap * sizeof *body.v));
    }
    for (i = 0; i < m.funcs.n; i++) {
        const Func *f = m.funcs.v + i;
        load_body(f);
        for (j = 0; j < body.n; j++) {
            const Insn *x = body.v + j;
            const Cabi *host;
            m.needs_vla |= uses_vla(x);
            if (x->op != O_CALL) continue;
            if (!is_direct(x)) { m.has_indirect = 1; find_sig(x, calls.v + x->width, 1); continue; }
            if (func_at(x->a[1].v)) continue;
            host = cabi_at(x->a[1].v);
            if (!host) fail("%.*s: call to 0x%llx, neither a function of the program nor a LibPy C function", f->name.n, f->name.p,
                (unsigned long long)x->a[1].v);
            if (one_of(host->name, longjmp_names)) m.has_sj = 1;
            if (is(host->name, "alloca")) m.has_alloca = 1;     /* compiled inline, and so is setjmp */
            else if (one_of(host->name, setjmp_names)) {
                Site *site = &PUSH(m.sites);
                site->id = m.sites.n - 1; site->func = i; site->insn = j; site->block = NONE; site->dst = x->a[0]; site->name = arg_text(x->a);
                if (site->dst.kind != 'r') fail("%.*s: setjmp without a register for its value", f->name.n, f->name.p);
                m.has_sj = 1;
            } else collect_import(f, x, calls.v + x->width, host->name);
        }
    }
    /* malloc/free for VLA, alloca and large stack frames: the program's own when it has them (wasm_libc), otherwise the
       host's, otherwise only the stack */
    has_malloc = defined("malloc"); has_free = defined("free");
    for (i = 0; i < m.cabi.n; i++) {
        if (is(m.cabi.v[i].name, "malloc")) host_malloc = i;
        if (is(m.cabi.v[i].name, "free")) host_free = i;
    }
    m.malloc_idx = m.free_idx = m.die_idx = m.yield_loop_idx = m.sj_enter_idx = m.sj_leave_idx = m.fidx_unknown_idx = NONE;
    m.has_alloc = (m.needs_vla || m.has_alloca || (has_malloc && has_free))
        && (has_malloc || host_malloc >= 0) && (has_free || host_free >= 0);
    for (k = 0; k < 2 && m.has_alloc; k++) {
        Str name = cstr(k ? "free" : "malloc");
        const char *result = k ? "void" : "u64";
        if (k ? has_free : has_malloc) continue;
        for (i = 0; i < m.imports.n; i++) {
            const Import *im = m.imports.v + i;
            if (same(im->cfunc, name) && im->nparams == 1 && is(im->params[0], "u64") && is(im->result, result)) break;
        }
        if (i == m.imports.n) {
            Str full = import_name(name);
            add_named("", k ? "free" : "malloc", "u64", result, intern_type(1, i64s, k ? 0 : I64));
            m.imports.v[i].name = full;
        }
        if (k) m.free_idx = i; else m.malloc_idx = i;
    }
    if (m.has_sj) {
        m.sj_enter_idx = add_named("__sj_enter", "sj_enter", "", "i64", intern_type(0, i64s, I64));
        m.sj_leave_idx = add_named("__sj_leave", "sj_leave", "i64", "void", intern_type(1, i64s, 0));
    }
    /* called for an address that is not a function of the program (a function of the host taken as a pointer, or a bad pointer) */
    if (m.has_indirect && m.cabi.n)
        m.fidx_unknown_idx = add_named("__fidx_unknown", "__fidx_unknown", "i64", "i64", intern_type(1, i64s, I64));
    /* a function of the host through a pointer: one import per signature, the host dispatches by the address in .pycabi */
    for (i = 0; i < m.sigs.n; i++) {
        Sig *sig = m.sigs.v + i;
        char *name = xmalloc(26), *params = xmalloc(4 * sig->t.np + 4);
        sprintf(name, i ? "__fidx_call$%d" : "__fidx_call", i);
        strcpy(params, "i64");
        for (k = 0; k < sig->t.np; k++) strcpy(params + 3 + 4 * k, sig->t.p[k] == F64 ? " f64" : " u64");
        sig->import = add_named(name, "__fidx_call", params, !sig->t.res ? "void" : sig->t.res == F64 ? "f64" : "i64", intern_target(sig));
    }
    if (m.yield_loops > 0) {
        if (!m.copy_stack) fail("--yield-loops requires --copy-stack");
        m.yield_loop_idx = add_named("__wasmgen_yield", "__wasmgen_yield", "", "void", intern_type(0, i64s, 0));
    }
    /* diagnostics at run time: (kind, a, b, index into meta.where) */
    if (m.needs_vla || m.has_alloca)
        m.die_idx = add_named("__wasmgen_die", "__wasmgen_die", "i64 i64 i64 i64", "void", intern_type(4, i64s, 0));
}

/* malloc, free and all that they call: their loops must not yield.  The code generated for alloca, VLAs and frames in
   the heap calls malloc and free by itself, not through a call of the IR, so it neither saves the frame before them nor
   looks at __cs_suspend after them.  These loops are bounded by the length of the free list. */
static void hidden_callees(void)
{
    ARRAY(int) work = { 0 };
    int i;
    for (i = 0; i < m.funcs.n && m.has_alloc; i++)
        if (m.funcs.v[i].idx == m.malloc_idx || m.funcs.v[i].idx == m.free_idx) PUSH(work) = i;
    while (work.n) {
        int k = work.v[--work.n];
        if (m.no_yield[k]) continue;
        m.no_yield[k] = 1;
        load_body(m.funcs.v + k);
        for (i = 0; i < calls.n; i++) {
            const Insn *x = body.v + calls.v[i].insn;
            const Func *f = is_direct(x) ? func_at(x->a[1].v) : NULL;
            if (f) PUSH(work) = f - m.funcs.v;
        }
    }
    free(work.v);
}

/* Index of the source position for diagnostics at run time */
static int where_id(const Func *f, const Insn *x)
{
    int i;
    Where *w;
    for (i = 0; i < m.where.n; i++) if (m.where.v[i].line == x->line && same(m.where.v[i].file, f->file)) return i;
    w = &PUSH(m.where);
    w->file = f->file; w->line = x->line;
    return i;
}

/* Sets of small numbers */
#define HAS(set, r) ((set)[(r) >> 6] >> ((r) & 63) & 1)
#define ADD(set, r) ((set)[(r) >> 6] |= (uint64_t)1 << ((r) & 63))

/* ---------------------------------------------------------------- one function */

typedef struct { int from, to, n, next[2]; } Blk;               /* next: successors, NONE is the end of the function */
typedef struct { int off, sentinel, *slots; } VaBlock;          /* slots: argument -> offset */
typedef struct { int n; uint64_t *v; } Slots;
/* -O1: what is known of the operands of an instruction, and the registers that it reads for the last time */
typedef struct { int reg; int64_t lo, hi; } Fact;
typedef struct { int nfacts, nlast, last[2]; Fact facts[2]; } Note;
static Note *notes;                             /* by instruction */

static struct {
    const Func *f;
    int nlocals;                                /* wasm parameters and locals made so far */
    int *regs, *args;                           /* register, argument -> its local + 1 */
    int tmp[2], tmp_float;                      /* + 1 */
    int fb, sp0, pc, sj_act, lj_save, entry_sp, heap_frame;
    int vla_hs, vla_vp, vla_tmp, vla_rec, vla_level, vla_found, vla_cur, vla_marker, vla_mark_token;
    int alloc_head, alloc_cur, cs_fp, cs_resumed;
    int cs_active, loops_yield, track_vla;
    int opt, first_float;                       /* -O1: rewritten by wasmopt; registers from first_float on hold only floats */
    const int *param_reg;                       /* parameter -> its register, or NONE */
    const Note *note;                           /* of the instruction that is being written, or NULL */
    int need, cs_sp, budget;                    /* budget: the local with the loop budget while it is kept there */
    int cs_exit, *case_of;                      /* depth of the block that spills a suspended frame; block -> its case in the dispatcher */
    int total, insn_index, nblocks, *block_of;
    Blk *blocks;
    VaBlock *va;                                /* by call */
    Site *sites;                                /* the calls of setjmp in this function */
    int nsites;
} g;
static ARRAY(uint8_t) local_types;

/* ---- locals */
static int local_type(int i) { return i < g.f->nw ? g.f->wparams[i] : local_types.v[i - g.f->nw]; }
static int new_local(int vt) { PUSH(local_types) = vt; return g.nlocals++; }
static int cached(int *slot, int vt) { if (!*slot) *slot = new_local(vt) + 1; return *slot - 1; }

/* One i64 local per IR register, for both integers and floats: a float is kept as its f64 bits.  The registers of the
   IR have no type, and `mov.u64 r4, r1` may move a float: a shared local makes that work. */
static int holds_float(const Arg *a) { return g.opt && (int)a->v >= g.first_float; }
static int ilocal(const Arg *a)
{
    if (a->kind != 'r') fail("%.*s: '%.*s' is not a register", g.f->name.n, g.f->name.p, arg_text(a).n, arg_text(a).p);
    return cached(g.regs + a->v, holds_float(a) ? F64 : I64);
}
static int arg_i(int k)
{
    if (k > max_arg) fail("%.*s: a call without arg #%d", g.f->name.n, g.f->name.p, k);
    return cached(g.args + k, I64);
}
static void get_f(const Arg *a) { get(ilocal(a)); if (!holds_float(a)) op(F64_REINTERPRET_I64); }
static void set_f(const Arg *a) { if (!holds_float(a)) op(I64_REINTERPRET_F64); set(ilocal(a)); }

/* ---- block structure */
static int index_of(uint64_t addr)              /* the instruction at addr or the first one after */
{
    int lo = 0, hi = body.n;
    while (lo < hi) { int mid = (lo + hi) / 2; if (body.v[mid].addr < addr) lo = mid + 1; else hi = mid; }
    return lo;
}
static int jump_index(const Insn *x)
{
    int at = find(insn_text(x), '@');
    uint64_t t;
    if (at < 0 || x->n < at + 9) fail("%.*s: a jump without a target", g.f->name.n, g.f->name.p);
    t = x->addr + at + 1 + (int64_t)(int32_t)hex(sub(insn_text(x), at + 1, at + 9));
    at = index_of(t);
    if (at >= body.n) fail("%.*s: jump to 0x%llx outside the function", g.f->name.n, g.f->name.p, (unsigned long long)t);
    return at;
}
static int target_of(const Insn *x) { return g.opt ? x->goal : jump_index(x); }
static void build_blocks(void)
{
    char *leader = ANEW(char, body.n + 1);
    int i, k = -1;
    g.block_of = ANEW(int, body.n + 1);
    if (body.n) leader[0] = 1;
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        if (IS_JUMP(x->op)) leader[target_of(x)] = leader[i + 1] = 1;
        else if (x->op == O_RET || x->op == O_NORETURN) leader[i + 1] = 1;
        else if (x->op == O_SWITCH || x->op == O_SWDISP || x->op == O_ENDSWITCH) leader[i] = 1;
        if (m.copy_stack && x->op == O_CALL) leader[i] = 1;     /* a copyable-stack resume re-executes the call */
    }
    for (i = 0; i < g.nsites; i++) leader[g.sites[i].insn + 1] = 1;     /* a longjmp resumes right after the call */
    for (g.nblocks = i = 0; i < body.n; i++) g.nblocks += leader[i];
    g.blocks = ANEW(Blk, g.nblocks);
    for (i = 0; i < body.n; i++) {
        if (leader[i]) g.blocks[++k].from = i;
        g.blocks[k].to = i + 1;
        g.block_of[i] = k;
    }
    g.block_of[body.n] = NONE;
    for (k = 0; k < g.nblocks; k++) {
        Blk *b = g.blocks + k;
        const Insn *last = body.v + b->to - 1;
        if (last->op == O_RET || last->op == O_NORETURN) continue;
        if (IS_JUMP(last->op)) b->next[b->n++] = g.block_of[target_of(last)];
        if (last->op != O_JMP) b->next[b->n++] = k + 1 < g.nblocks ? k + 1 : NONE;
    }
}

/* A jump into the scope of a variable length array (C11 6.8.6.1p1, 6.8.4.2p2): tcc accepts it, so the IR has to show
   that every use of an array is reached after the array's slot was filled. */
static int slot_at(const Slots *st, uint64_t slot) { int i; for (i = 0; i < st->n; i++) if (st->v[i] == slot) return i; return NONE; }
static int is_vla_slot(const Arg *a)
{
    int i;
    for (i = 0; i < vlas.n && a->kind == 'L' && a->mem; i++) if ((uint64_t)(int64_t)vlas.v[i] == a->v) return 1;
    return 0;
}
/* The slots filled at the end of block k, in st; the instruction that uses an empty one, or NONE */
static int fill_slots(Slots *st, int k)
{
    int i, at;
    for (i = g.blocks[k].from; i < g.blocks[k].to; i++) {
        const Insn *x = body.v + i;
        if (x->op == O_ST && x->a[1].kind == 's') {
            at = slot_at(st, x->a[0].v);
            if (at >= 0) st->n = at;
            if (st->n > body.n) return i;
            st->v[st->n++] = x->a[0].v;
        } else if (x->op == O_LD && (is_vla_slot(x->a + 1) || x->a[0].kind == 's')) {
            at = slot_at(st, x->a[1].v);
            if (at < 0) return i;
            /* before a goto everything is given back, its label takes it again */
            if (x->a[0].kind == 's' && !(i && body.v[i - 1].op == O_GOTO)) st->n = at + 1;
        }
    }
    return NONE;
}
static void check_vla_jumps(void)
{
    Slots *entry, st;
    char *known;
    ARRAY(int) work = { 0 };
    int i, j, k, fills = 1;
    if (!vlas.n) return;
    for (i = 0; i < body.n; i++) fills += body.v[i].op == O_ST && body.v[i].a[1].kind == 's';
    st.v = ANEW(uint64_t, fills);
    entry = ANEW(Slots, g.nblocks);
    known = ANEW(char, g.nblocks);
    known[0] = 1;
    PUSH(work) = 0;
    while (work.n) {
        k = work.v[--work.n];
        st.n = entry[k].n;
        for (i = 0; i < st.n; i++) st.v[i] = entry[k].v[i];
        if (fill_slots(&st, k) >= 0) continue;  /* reported below */
        for (j = 0; j < g.blocks[k].n; j++) {
            int t = g.blocks[k].next[j], n;
            if (t < 0) continue;
            if (!known[t]) {
                known[t] = 1;
                entry[t].n = st.n;
                entry[t].v = ANEW(uint64_t, st.n);
                for (i = 0; i < st.n; i++) entry[t].v[i] = st.v[i];
            } else {
                /* what is filled on every way (in the order of filling) */
                for (n = i = 0; i < entry[t].n; i++) if (slot_at(&st, entry[t].v[i]) >= 0) entry[t].v[n++] = entry[t].v[i];
                if (n == entry[t].n) continue;
                entry[t].n = n;
            }
            PUSH(work) = t;
        }
    }
    free(work.v);
    for (k = 0; k < g.nblocks; k++) {
        char line[16] = "?";
        if (!known[k]) continue;
        st.n = entry[k].n;
        for (i = 0; i < st.n; i++) st.v[i] = entry[k].v[i];
        i = fill_slots(&st, k);
        if (i < 0) continue;
        if (body.v[i].line) sprintf(line, "%d", body.v[i].line);
        fail("%.*s:%s: jump into the scope of a variable length array (%.*s; C11 6.8.6.1p1, 6.8.4.2p2)",
            g.f->file.n ? g.f->file.n : 1, g.f->file.n ? g.f->file.p : "?", line, g.f->name.n, g.f->name.p);
    }
}

/* The frame below the IR frame: a va block for each call of a variadic function.  The word after the last vararg is
   zeroed by the caller: scanf has no other way to know how many arguments were passed. */
static void layout_frame(void)
{
    int i, k, off = (g.need + 15) & ~15;
    g.va = ANEW(VaBlock, calls.n);
    for (i = 0; i < calls.n; i++) {
        const Call *call = calls.v + i;
        const Insn *x = body.v + call->insn;
        const Func *f = is_direct(x) ? func_at(x->a[1].v) : NULL;
        int size = 0;
        if (!f || !f->vararg) continue;
        g.va[i].slots = ANEW(int, call->n);
        for (k = f->nparams; k < call->n; k++) {
            const Insn *arg;
            if (call->args[k] < 0) continue;
            arg = body.v + call->args[k];
            g.va[i].slots[k] = size;
            size += arg->ty == T_BLOCK ? (arg->width + 7) & ~7 : 8;
        }
        g.va[i].sentinel = size;
        off += size + 8;
        g.va[i].off = -off;
    }
    g.total = (off + 15) & ~15;
}

/* ---- operands */
static void norm_int(int ty)
{
    static const int extend[] = { I64_EXTEND8_S, I64_EXTEND16_S, I64_EXTEND32_S };
    if (!IS_INT(ty) || BITS(ty) == 64) return;
    if (SIGNED(ty)) op(extend[(ty - T_I8) / 2]);
    else { i64c(((int64_t)1 << BITS(ty)) - 1); op(I64_AND); }
}
static int64_t norm_const(uint64_t v, int ty)
{
    switch (ty) {
    case T_I8: return (int8_t)v;
    case T_U8: return (uint8_t)v;
    case T_I16: return (int16_t)v;
    case T_U16: return (uint16_t)v;
    case T_I32: return (int32_t)v;
    case T_U32: return (uint32_t)v;
    default: return (int64_t)v;
    }
}
static void round_f32(void) { op(F32_DEMOTE_F64); op(F64_PROMOTE_F32); }

static int fits(const Arg *a, int ty)           /* the optimizer has proved that the operand already is a value of type ty */
{
    int i, bits = BITS(ty);
    if (!g.note || !IS_INT(ty) || bits == 64) return 0;
    for (i = g.note->nfacts - 1; i >= 0; i--) {
        const Fact *x = g.note->facts + i;
        if (x->reg != (int)a->v) continue;
        return SIGNED(ty) ? x->lo >= -((int64_t)1 << (bits - 1)) && x->hi < (int64_t)1 << (bits - 1) : x->lo >= 0 && x->hi < (int64_t)1 << bits;
    }
    return 0;
}
static void push_int(const Arg *a, int norm)    /* norm: a type, or T_NONE for the value as it is */
{
    if (a->kind == 'r') { get(ilocal(a)); if (!fits(a, norm)) norm_int(norm); }
    else if (a->kind == '#') i64c(norm_const(a->v, norm));
    else if (a->kind == '$') i64c((int64_t)a->v);
    else fail("%.*s: bad integer operand '%.*s'", g.f->name.n, g.f->name.p, arg_text(a).n, arg_text(a).p);
}
static void push_float(const Arg *a)
{
    if (a->kind == 'r') get_f(a);
    else if (a->kind == 'f') f64bits(a->v);
    else if (a->kind == '#') f64c(a->big ? (double)a->v : (double)(int64_t)a->v);
    else fail("%.*s: bad float operand '%.*s'", g.f->name.n, g.f->name.p, arg_text(a).n, arg_text(a).p);
}
static void push_typed(int ty, const Arg *a) { push_float(a); if (ty == T_F32) op(F32_DEMOTE_F64); }
static void push_frame_ptr(int64_t off) { get(g.fb); i64c(off); op(I64_ADD); }
static void push_frame_addr(int64_t off) { push_frame_ptr(off); op(I32_WRAP_I64); }
static uint64_t push_addr(const Arg *a)         /* an i32 address; -> the offset to add to it in the instruction */
{
    if (a->kind == 'L') {
        if (g.opt && g.total + (int64_t)a->v >= 0) { get(g.sp0); op(I32_WRAP_I64); return g.total + a->v; }
        push_frame_addr((int64_t)a->v);
    } else if (a->kind == '$' || a->kind == '#') i32c((int64_t)a->v);
    else if (a->kind == 'r') {
        uint32_t off = 0;
        get(ilocal(a));
        if (last.plus_to == HERE && last.plus_to) {     /* p + n of an object below 4 GB: the sum cannot wrap */
            off = last.plus;
            c->n -= last.plus_to - last.plus_from;
            last.plus_to = 0;
        }
        op(I32_WRAP_I64);
        return off;
    } else fail("%.*s: bad memory operand '%.*s'", g.f->name.n, g.f->name.p, arg_text(a).n, arg_text(a).p);
    return 0;
}
static void push_arg_local(int ty, int k) { get(arg_i(k)); if (IS_FLOAT(ty)) op(F64_REINTERPRET_I64); }
static void load(int ty, uint64_t off)
{
    static const int loads[] = { I64_LOAD8_S, I64_LOAD8_U, I64_LOAD16_S, I64_LOAD16_U, I64_LOAD32_S, I64_LOAD32_U, I64_LOAD, I64_LOAD };
    if (ty == T_F32) { mem(F32_LOAD, 2, off); op(F64_PROMOTE_F32); }
    else if (ty == T_F64) mem(F64_LOAD, 3, off);
    else mem(loads[ty - T_I8], (ty - T_I8) / 2, off);
}
static void store(int ty, uint64_t off)
{
    static const int stores[] = { I64_STORE8, I64_STORE16, I64_STORE32, I64_STORE };
    if (ty == T_F32) { op(F32_DEMOTE_F64); mem(F32_STORE, 2, off); }
    else if (ty == T_F64) mem(F64_STORE, 3, off);
    else mem(stores[(ty - T_I8) / 2], (ty - T_I8) / 2, off);
}

static const Arg zero = { 0, 0, 0, '#', 0, 0 };
/* The allocator and its helpers are the fallback itself: their frames must never be moved to the heap, or a nearly full
   stack makes malloc_impl call malloc for its own frame forever. */
static const char *const alloc_internal[] = {
    "malloc", "malloc_impl", "free", "heap_init", "free_insert", "free_remove", "trim_tail", "heap_mark", "heap_check_ptr", NULL
};

/* ---- prologue / epilogue */
static void prologue(void)
{
    gget(G_SP); set(g.fb);
    if (g.total > 0 && m.has_alloc) {
        /* a frame that does not fit above the stack reserve goes to the heap: the program stack stays where the
           caller left it, so the C stack limit of wasm does not decide how deep C recursion goes */
        gget(G_SP); set(g.entry_sp); get(g.fb); i64c(g.total); op(I64_SUB); set(g.sp0);
        if (!one_of(g.f->name, alloc_internal)) {
            /* keep STACK_RESERVE bytes of stack above the data segment for libc helpers (malloc/free and friends)
               called from this frame */
            get(g.sp0); gget(G_SL); i64c(STACK_RESERVE); op(I64_ADD); op(I64_LT_S); op2(IF, VOID);
            i64c(g.total); op(CALL); u(m.malloc_idx); set(g.heap_frame);
            get(g.heap_frame); i64c(g.total); op(I64_ADD); set(g.fb); get(g.heap_frame);
            set(g.sp0); op(ELSE); get(g.sp0); gset(G_SP); op(END);
        } else {
            get(g.sp0); gset(G_SP);
        }
        for (int off = 0; off < g.total && !g.opt; off += 8) {
            get(g.sp0); op(I32_WRAP_I64); i64c(0); mem(I64_STORE, 3, off);
        }
    } else if (g.total > 0) {
        get(g.fb); i64c(g.total); op(I64_SUB); set(g.sp0); get(g.sp0); gget(G_SL);
        op(I64_LT_S); op2(IF, VOID); op2(UNREACHABLE, END); get(g.sp0); gset(G_SP);
        for (int off = 0; off < g.total && !g.opt; off += 8) {
            get(g.sp0); op(I32_WRAP_I64); i64c(0); mem(I64_STORE, 3, off);
        }
    }
    for (int k = 0; k < g.f->nparams; k++) {
        int ty = g.f->params[k].ty;
        if (g.opt && g.param_reg[k] >= 0) {
            Arg to = zero;
            to.kind = 'r'; to.v = g.param_reg[k];
            get(k);
            if (ty == T_F32) round_f32();
            if (IS_FLOAT(ty)) set_f(&to); else { norm_int(ty); set(ilocal(&to)); }
            continue;
        }
        push_frame_addr(g.f->params[k].off);
        get(k);
        norm_int(ty);
        store(ty, 0);
    }
    if (g.sj_act >= 0) {
        /* register this setjmp activation so a longjmp can be told apart from a longjmp to a dead frame */
        op(CALL); u(m.sj_enter_idx); set(g.sj_act);
    }
}

static void lj_save_clear(void)
{
    if (g.lj_save < 0) return;
    gget(G_LJ); set(g.lj_save); i64c(0); gset(G_LJ);
}

static void lj_restore(void)
{
    if (g.lj_save < 0) return;
    get(g.lj_save); gset(G_LJ);
}

static void free_vla_list(void)
{
    if (m.free_idx < 0) return;
    op2(BLOCK, VOID); op2(LOOP, VOID); get(g.vla_hs); op(I64_EQZ); op(BR_IF); u(1);
    get(g.vla_hs); set(g.vla_cur); get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 0);
    set(g.vla_hs); get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 24); op(CALL);
    u(m.free_idx); get(g.vla_cur); op(CALL); u(m.free_idx); op(BR); u(0);
    op(END); op(END);
}

static void free_alloca_list(void)
{
    if (m.free_idx < 0) return;
    op2(BLOCK, VOID); op2(LOOP, VOID); get(g.alloc_head); op(I64_EQZ); op(BR_IF); u(1);
    get(g.alloc_head); set(g.alloc_cur); get(g.alloc_cur); op(I32_WRAP_I64);
    mem(I64_LOAD, 3, 0); set(g.alloc_head); get(g.alloc_cur); op(CALL); u(m.free_idx);
    op(BR); u(0); op(END); op(END);
}

static void emit_default_value(void);
static void emit_epilogue(void)
{
    if (g.sj_act >= 0) {
        /* sj_leave in the epilogue: every exit path (including an unwinding return) drops this activation */
        get(g.sj_act); op(CALL); u(m.sj_leave_idx);
    }
    if (g.vla_hs >= 0 || g.alloc_head >= 0 || (g.total > 0 && m.has_alloc)) {
        lj_save_clear();
    }
    if (g.vla_hs >= 0) {
        free_vla_list();
    }
    if (g.alloc_head >= 0) {
        free_alloca_list();
    }
    if (g.total > 0 && m.has_alloc) {
        get(g.heap_frame); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID); get(g.heap_frame); op(CALL);
        u(m.free_idx); op(END);
    }
    if (g.vla_hs >= 0 || g.alloc_head >= 0 || (g.total > 0 && m.has_alloc)) {
        lj_restore();
    }
    if (g.total > 0) {
        if (m.has_alloc) get(g.entry_sp);
        else get(g.fb);
        gset(G_SP);
    }
    if (g.cs_active) {
        get(g.cs_fp); gset(G_CS_TOP);
    }
}

static void emit_return_default(void)
{
    emit_epilogue();
    emit_default_value();
}

static void emit_default_value(void)
{
    if (!g.f->res_vt) {
        op(RETURN);
    } else if (g.f->res_vt == F64) { f64c(0); op(RETURN); }
    else { i64c(0); op(RETURN); }
}

/* ---- copyable-stack instrumentation (--copy-stack) */

/* Every wasm local the body can use is made before any code: blocks are emitted in reverse order, and a local made later
   would be missing from the spills of the blocks emitted earlier. */
static void cs_preallocate_locals(void)
{
    int i, k;
    for (i = 0; i < body.n; i++)
        for (k = body.v[i].nargs - 1; k >= 0; k--) if (body.v[i].a[k].kind == 'r' && !body.v[i].a[k].mem) ilocal(body.v[i].a + k);
    for (k = 0; k <= max_arg; k++) arg_i(k);
    cached(g.tmp, I64);
    cached(g.tmp + 1, I64);
    cached(&g.tmp_float, F64);
    for (k = 0; g.opt && k < g.f->nparams; k++) {
        Arg a = zero;
        a.kind = 'r'; a.v = g.param_reg[k];
        if (g.param_reg[k] >= 0) ilocal(&a);
    }
}
/* The wasm locals in the shadow frame, in a stable order: all but the two that find the frame */
#define CS_LOCALS(i, off) (i = 0, off = 16; i < g.nlocals; i++) if (i != g.cs_fp && i != g.cs_resumed)

static void emit_cs_store_locals(void)          /* spills the frame: __sp and every wasm local */
{
    int i, off;
    if (g.cs_sp >= 0) {                         /* -O1: the id is needed by a spilled frame only */
        get(g.cs_fp); op(I32_WRAP_I64); i64c(g.f->idx); mem(I64_STORE, 3, 0);
    }
    get(g.cs_fp); op(I32_WRAP_I64);
    if (g.cs_sp >= 0) get(g.cs_sp); else gget(G_SP);    /* after a suspended call __sp is the callee's */
    mem(I64_STORE, 3, 8);
    for CS_LOCALS(i, off) {
        get(g.cs_fp); op(I32_WRAP_I64); get(i);
        if (local_type(i) == F64) op(I64_REINTERPRET_F64);
        else if (local_type(i) == I32) op(I64_EXTEND_I32_U);
        mem(I64_STORE, 3, off);
        off += 8;
    }
}

/* Restore a saved frame when resuming, otherwise run the normal prologue and reserve this call's shadow frame. */
static void emit_cs_entry(void)
{
    int i, off, fsize = 16 + 8 * (g.nlocals - 2), fid = g.f->idx;
    /* G_CS_CUR != 0 and the frame at it belongs to this function */
    gget(G_CS_CUR); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID); gget(G_CS_CUR); set(g.cs_fp);
    get(g.cs_fp); op(I32_WRAP_I64); mem(I64_LOAD, 3, 0); i64c(fid); op(I64_EQ); op2(IF, VOID);
    /* restore G_SP and every local from the shadow frame */
    get(g.cs_fp); op(I32_WRAP_I64); mem(I64_LOAD, 3, 8); gset(G_SP);
    for CS_LOCALS(i, off) {
        get(g.cs_fp); op(I32_WRAP_I64); mem(I64_LOAD, 3, off);
        if (local_type(i) == F64) op(F64_REINTERPRET_I64);
        else if (local_type(i) == I32) op(I32_WRAP_I64);
        set(i);
        off += 8;
    }
    get(g.cs_fp); i64c(fsize); op(I64_ADD); gset(G_CS_CUR); gget(G_CS_CUR); gget(G_CS_TOP);
    op(I64_EQ); op2(IF, VOID); i64c(0); gset(G_CS_CUR); op(END); i32c(1); set(g.cs_resumed);
    op(END); op(END);
    /* normal entry: build the C frame, then reserve a shadow frame */
    get(g.cs_resumed); op(I32_EQZ); op2(IF, VOID);
    prologue();
    if (g.cs_sp >= 0) { gget(G_SP); set(g.cs_sp); }
    gget(G_CS_TOP); set(g.cs_fp);
    if (g.cs_sp < 0) { get(g.cs_fp); op(I32_WRAP_I64); i64c(fid); mem(I64_STORE, 3, 0); }
    gget(G_CS_TOP); i64c(fsize); op(I64_ADD); gset(G_CS_TOP); op(END);
}

static void emit_cs_save(int block_idx)
{
    /* Spill the frame before a call: the call instruction writes its result into a local, and that local may be one
       of the call's inputs (tinycc reuses the argument register for the result), so the state to re-execute the
       call on resume must be the state before it, not after. */
    i32c(block_idx); set(g.pc);
    emit_cs_store_locals();
}

static int case_of(int block) { return g.case_of ? g.case_of[block] : block; }
static void emit_cs_after_call(int block)
{
    /* If the call suspended, return a default value; the frame was already spilled by emit_cs_save before the call. */
    gget(G_CS_SUSP); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID);
    if (g.cs_sp >= 0) {
        /* -O1 keeps more values in wasm locals, so the frame is spilled only when the call did suspend; the call's result
           is in a register of its own (split_results), every other local is as before the call */
        i32c(case_of(block)); set(g.pc);
        op(BR); u(g.cs_exit + 1);               /* to the one place that spills the frame */
    } else emit_default_value();
    op(END);
}

static void emit_loop_yield(int target_block)
{
    /* --yield-loops N: decrement the global loop budget on a backward branch and, when it reaches zero, save this
       frame (pc = loop target) and ask the host to yield. The host suspends the process, the scheduler returns to
       the event loop and resumes it at the loop header. The code after the call is the normal (not suspended) path. */
    if (g.budget >= 0) {                        /* a loop without calls counts in a wasm local */
        get(g.budget); i64c(1); op(I64_SUB); op(LOCAL_TEE); u(g.budget);
    } else {
        gget(G_LOOP_BUDGET); i64c(1); op(I64_SUB); gset(G_LOOP_BUDGET); gget(G_LOOP_BUDGET);
    }
    op(I64_EQZ); op2(IF, VOID); i64c(m.yield_loops);
    if (g.budget >= 0) { op(LOCAL_TEE); u(g.budget); }
    gset(G_LOOP_BUDGET); i32c(case_of(target_block)); set(g.pc);
    if (g.cs_sp < 0) emit_cs_store_locals();
    op(CALL); u(m.yield_loop_idx); gget(G_CS_SUSP); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID);
    if (g.cs_sp < 0) emit_default_value(); else { op(BR); u(g.cs_exit + 2); }
    op(END); op(END);
}

static void emit_block(int i);
static void emit_machine(void)
{
    int K = g.nblocks;
    /* block $exit; loop $dispatch; block $b0; ...; block $b(K-1); local.get $pc; br_table K-1..0 0; end; <code of
       block K-1>; end; <code of block K-2>; ...; end; <code of block 0>; end; end Branching to the label of block i
       lands right after its `end`, i.e. at the start of block i's code; `br` to $dispatch from the code of block i
       has depth i (i + 1 inside an `if`). */
    op2(BLOCK, VOID); op2(LOOP, VOID);
    for (int _ = 0; _ < K; _++) {
        op2(BLOCK, VOID);
    }
    get(g.pc); op(BR_TABLE); u(K);
    for (int i = 0; i < K; i++) {
        u(((K - 1) - i));
    }
    u(0);
    for (int i = K - 1; i >= 0; i--) {
        op(END);
        emit_block(i);
    }
    op(END);    /* loop */
    op(END);    /* exit */
    if (g.f->res_vt) {
        /* the dispatch loop never exits by falling out; satisfy validation */
        op(UNREACHABLE);
    }
}

static void emit_insn(const Insn *x);
static void emit_lj_check(int i);

static void emit_fall(int next, int depth)
{
    if (next < 0) emit_return_default();
    else { i32c(next); set(g.pc); op(BR); u(depth); }
}
static void emit_jump(int target, int from)     /* sets pc; the loop back edges count */
{
    if (g.loops_yield && target <= from) emit_loop_yield(target);
    i32c(target); set(g.pc);
}
static void dies(int j)                         /* the locals that instruction j reads for the last time */
{
    int k;
    last.ndying = 0;
    /* a suspended call runs again from its locals: they must have been written */
    if (body.v[j].op == O_CALL && g.cs_active) return;
    for (k = 0; k < notes[j].nlast; k++) last.dying[last.ndying++] = g.regs[notes[j].last[k]] - 1;
}
static void emit_body(int i)                    /* the instructions of block i without its jump */
{
    const Blk *b = g.blocks + i;
    int j;
    for (j = b->from; j < b->to; j++) {
        const Insn *x = body.v + j;
        g.insn_index = j;
        if (g.cs_active && x->op == O_CALL && g.cs_sp < 0) emit_cs_save(i);
        if (g.opt) { g.note = notes + j; dies(j); }
        emit_insn(x);
        if (x->op != O_CALL) continue;
        if (g.cs_active) emit_cs_after_call(i);
        if (m.has_sj) emit_lj_check(i);         /* a longjmp may have been delivered by this call */
    }
}
static void emit_block(int i)
{
    const Blk *b = g.blocks + i;
    const Insn *last = body.v + b->to - 1;
    emit_body(i);
    if (last->op == O_JMP) {
        emit_jump(b->next[0], i); op(BR); u(i);
    } else if (last->op == O_BNZ || last->op == O_BZ) {
        push_int(last->a, T_NONE);
        op(I64_EQZ); op2(IF, VOID);
        if (last->op == O_BZ) emit_jump(b->next[0], i); else emit_fall(b->next[1], i + 1);
        op(ELSE);
        if (last->op == O_BZ) emit_fall(b->next[1], i + 1); else emit_jump(b->next[0], i);
        op(END); op(BR); u(i);
    } else if (last->op != O_RET && last->op != O_NORETURN) emit_fall(b->next[0], i);
}

/* ---- structured control flow (-O1)

   Blocks as wasm block/loop/if instead of cases of the dispatcher.  Without suspension points the whole function is one
   tree (Ramsey, "Beyond Relooper": a block with several forward entries closes a wasm `block`, a loop header opens a
   `loop`).  A copyable stack enters a function in the middle, so there the dispatcher stays and only a natural loop
   becomes a tree, in the case of its header; a block inside the loop that can be resumed has a plain case of its own, and
   control gets back into the tree at the next header it meets. */
enum { EVERY = -2 };                            /* a region is the header of a loop, EVERY or NONE */
enum { A_TREE, A_JUMP, A_ELSE, A_CLOSE, A_TURN };
enum { C_IF, C_LOOP, C_AFTER, C_CASE, C_DISPATCH, C_SPILL };
typedef struct { int what, region, b, t; } Act;
typedef struct { int kind, b; } Ctx;
static struct {
    int norder, *order, *num, *idom;            /* reverse postorder; block -> its place there, NONE when nothing reaches it */
    int *npred, **pred, *nkids, **kids;         /* kids: in the dominator tree, in the order of num */
    uint64_t **loop;                            /* header -> its blocks, only for loops that are entered through the header alone
                                                   and hold no other kind of cycle */
    char *quiet;                                /* headers of the loops that call nothing: they count their turns in a local */
    int clean;                                  /* no other cycles at all */
    int turn, counter;                          /* the loop that counts now, or NONE; its local */
    ARRAY(Act) todo;                            /* what is still to be written, the next one last */
    ARRAY(Ctx) ctx;                             /* the wasm blocks that are open */
} fl;

static int dominates(int a, int b) { while (fl.num[b] > fl.num[a]) b = fl.idom[b]; return a == b; }
static void flow(void)
{
    int n = g.nblocks, i, j, k, b, changed = 1, npreds = 0, *stack = ANEW(int, n + 1), *at = ANEW(int, n), *room;
    ARRAY(int) bad = { 0 }, work = { 0 };       /* bad: pairs of blocks */
    fl.order = ANEW(int, n); fl.num = ANEW(int, n); fl.idom = ANEW(int, n);
    fl.npred = ANEW(int, n); fl.pred = ANEW(int *, n); fl.nkids = ANEW(int, n); fl.kids = ANEW(int *, n);
    fl.loop = ANEW(uint64_t *, n);
    for (b = 0; b < n; b++) fl.num[b] = fl.idom[b] = NONE;
    fl.norder = n; k = 0;
    stack[k++] = 0; fl.num[0] = 0;
    while (k) {
        const Blk *x = g.blocks + (b = stack[k - 1]);
        while (at[b] < x->n && (x->next[at[b]] < 0 || fl.num[x->next[at[b]]] >= 0)) at[b]++;
        if (at[b] < x->n) { int t = x->next[at[b]++]; fl.num[t] = 0; stack[k++] = t; }
        else { fl.order[--fl.norder] = b; k--; }
    }
    fl.order += fl.norder; fl.norder = n - fl.norder;
#define SUCCESSORS(i, b, j, t) \
    for (i = 0; i < fl.norder; i++) for (b = fl.order[i], j = 0; j < g.blocks[b].n; j++) if ((t = g.blocks[b].next[j]) >= 0)
    int t;
    for (i = 0; i < fl.norder; i++) fl.num[fl.order[i]] = i;
    SUCCESSORS(i, b, j, t) { fl.npred[t]++; npreds++; }
    room = ANEW(int, npreds + fl.norder);
    for (i = 0; i < fl.norder; i++) { b = fl.order[i]; fl.pred[b] = room; room += fl.npred[b]; fl.npred[b] = 0; }
    SUCCESSORS(i, b, j, t) fl.pred[t][fl.npred[t]++] = b;
    fl.idom[0] = 0;
    while (changed) {
        changed = 0;
        for (i = 1; i < fl.norder; i++) {
            int was = NONE;
            b = fl.order[i];
            for (j = 0; j < fl.npred[b]; j++) {
                int p = fl.pred[b][j];
                if (fl.idom[p] < 0) continue;
                if (was < 0) { was = p; continue; }
                while (was != p) {
                    while (fl.num[was] > fl.num[p]) was = fl.idom[was];
                    while (fl.num[p] > fl.num[was]) p = fl.idom[p];
                }
            }
            if (fl.idom[b] != was) { fl.idom[b] = was; changed = 1; }
        }
    }
    for (i = 1; i < fl.norder; i++) fl.nkids[fl.idom[fl.order[i]]]++;
    for (i = 0; i < fl.norder; i++) { b = fl.order[i]; fl.kids[b] = room; room += fl.nkids[b]; fl.nkids[b] = 0; }
    for (i = 1; i < fl.norder; i++) { b = fl.order[i]; k = fl.idom[b]; fl.kids[k][fl.nkids[k]++] = b; }
    SUCCESSORS(i, b, j, t) {
        if (fl.num[t] > fl.num[b]) continue;
        if (!dominates(t, b)) { PUSH(bad) = b; PUSH(bad) = t; continue; }
        if (!fl.loop[t]) { fl.loop[t] = ANEW(uint64_t, n / 64 + 1); ADD(fl.loop[t], t); }
        PUSH(work) = b;
        while (work.n) {
            int x = work.v[--work.n];
            if (HAS(fl.loop[t], x)) continue;
            ADD(fl.loop[t], x);
            for (k = 0; k < fl.npred[x]; k++) PUSH(work) = fl.pred[x][k];
        }
    }
    fl.clean = !bad.n;
    for (i = 0; i < bad.n; i += 2)
        for (b = 0; b < n; b++) if (fl.loop[b] && HAS(fl.loop[b], bad.v[i]) && HAS(fl.loop[b], bad.v[i + 1])) fl.loop[b] = NULL;
    free(bad.v);
    free(work.v);
}

static int in_region(int region, int b) { return region == EVERY ? fl.num[b] >= 0 : region >= 0 && HAS(fl.loop[region], b); }
static int merges(int region, int b)            /* several ways forward lead to b */
{
    int i, n = 0;
    for (i = 0; i < fl.npred[b] && n < 2; i++) n += in_region(region, fl.pred[b][i]) && fl.num[fl.pred[b][i]] < fl.num[b];
    return n > 1;
}
static void act(int what, int region, int b, int t)
{
    Act *x = &PUSH(fl.todo);
    x->what = what; x->region = region; x->b = b; x->t = t;
}
static void open(int kind, int b) { Ctx *x = &PUSH(fl.ctx); x->kind = kind; x->b = b; }
static void branch(int kind, int b)             /* to the innermost block of this kind */
{
    int i = fl.ctx.n - 1;
    while (fl.ctx.v[i].kind != kind || fl.ctx.v[i].b != b) i--;
    op(BR); u(fl.ctx.n - 1 - i);
}
static void count_turns(int loop) { fl.turn = loop; g.budget = loop >= 0 ? fl.counter : NONE; }

static void structured_jump(int region, int b, int t)           /* from block b to block t */
{
    int back;
    if (t < 0) { emit_return_default(); return; }
    back = fl.num[t] <= fl.num[b];
    if (fl.turn >= 0 && !HAS(fl.loop[fl.turn], t)) {            /* leaving the loop: hand the count back */
        act(A_TURN, 0, fl.turn, 0);
        count_turns(NONE);
        get(fl.counter); gset(G_LOOP_BUDGET);
    }
    if (g.loops_yield && (back || t <= b)) { g.cs_exit = fl.ctx.n - 1; emit_loop_yield(t); }
    if (region == NONE || !in_region(region, t)) { i32c(case_of(t)); set(g.pc); branch(C_DISPATCH, 0); }
    else if (back) branch(C_LOOP, t);
    else if (merges(region, t)) branch(C_AFTER, t);
    else act(A_TREE, region, t, 0);
}
static void straight(int region, int b)         /* one block and its jump */
{
    const Blk *x = g.blocks + b;
    const Insn *end = body.v + x->to - 1;
    g.cs_exit = fl.ctx.n - 1;
    emit_body(b);
    if (end->op == O_BZ || end->op == O_BNZ) {
        int yes = x->next[end->op == O_BZ], no = x->next[end->op == O_BNZ];
        g.note = NULL;
        dies(x->to - 1);
        push_int(end->a, T_NONE);
        if (test()) { int t = yes; yes = no; no = t; }
        op2(IF, VOID);
        open(C_IF, 0);
        act(A_CLOSE, 0, 0, 0);
        act(A_JUMP, region, b, yes);
        act(A_ELSE, 0, 0, 0);
        act(A_JUMP, region, b, no);
    } else if (end->op != O_RET && end->op != O_NORETURN) structured_jump(region, b, x->next[0]);
}
static void tree(int region, int b)
{
    int i, loop = 0, turn = fl.turn;
    for (i = 0; i < fl.npred[b] && !loop; i++) loop = fl.num[fl.pred[b][i]] >= fl.num[b] && in_region(region, fl.pred[b][i]);
    act(A_TURN, 0, turn, 0);
    if (turn >= 0 && !HAS(fl.loop[turn], b)) count_turns(NONE);  /* code after the loop, inside its `loop` */
    if (fl.turn < 0 && loop && fl.quiet[b]) { gget(G_LOOP_BUDGET); set(fl.counter); count_turns(b); }
    if (loop) { act(A_CLOSE, 0, 0, 0); op2(LOOP, VOID); open(C_LOOP, b); }
    for (i = fl.nkids[b] - 1; i >= 0; i--) {
        int k = fl.kids[b][i];
        if (!in_region(region, k) || !merges(region, k)) continue;
        act(A_TREE, region, k, 0);
        act(A_CLOSE, 0, 0, 0);
        op2(BLOCK, VOID); open(C_AFTER, k);
    }
    straight(region, b);
}
static void run(void)                           /* everything that is to be done, without recursion */
{
    while (fl.todo.n) {
        Act x = fl.todo.v[--fl.todo.n];
        switch (x.what) {
        case A_TREE: tree(x.region, x.b); break;
        case A_JUMP: structured_jump(x.region, x.b, x.t); break;
        case A_ELSE: op(ELSE); break;
        case A_CLOSE: op(END); fl.ctx.n--; break;
        case A_TURN: count_turns(x.b); break;
        }
    }
}

static void emit_structured(void)
{
    int n = g.nblocks, i, j, b, t, k, ncases = 0, nresume = 0, any_quiet = 0, *cases;
    char *has_call = ANEW(char, n), *seen = ANEW(char, n);
    ARRAY(int) work = { 0 };
    flow();
    fl.quiet = ANEW(char, n);
    for (i = 0; i < fl.norder; i++)
        for (b = fl.order[i], j = g.blocks[b].from; j < g.blocks[b].to; j++) has_call[b] |= body.v[j].op == O_CALL;
    if (g.cs_active) {                          /* where the function is entered again */
        seen[0] = 1;
        for (i = 0; i < fl.norder; i++) {
            b = fl.order[i];
            if (has_call[b]) { nresume++; if (!seen[b]) { seen[b] = 1; PUSH(work) = b; } }
        }
        if (g.loops_yield) SUCCESSORS(i, b, j, t) {
            if (t > b && fl.num[t] > fl.num[b]) continue;
            nresume++;
            if (!seen[t]) { seen[t] = 1; PUSH(work) = t; }
        }
    }
    if (!fl.clean || nresume) {
        seen[0] = 1;
        PUSH(work) = 0;
        while (work.n) {
            b = work.v[--work.n];
            for (i = 0; i < n; i++) {
                if (fl.loop[b] ? !HAS(fl.loop[b], i) : i != b) continue;
                for (j = 0; j < g.blocks[i].n; j++) {
                    t = g.blocks[i].next[j];
                    if (t >= 0 && !seen[t] && !(fl.loop[b] && HAS(fl.loop[b], t))) { seen[t] = 1; PUSH(work) = t; }
                }
            }
        }
        g.case_of = ANEW(int, n);
    }
    free(work.v);
    cases = ANEW(int, n);
    for (b = 0; b < n && g.case_of; b++) if (seen[b]) { g.case_of[b] = ncases; cases[ncases++] = b; }
    for (b = 0; b < n && g.loops_yield; b++) {
        if (!fl.loop[b]) continue;
        for (i = 0; i < n && !(HAS(fl.loop[b], i) && has_call[i]); i++) {}
        any_quiet |= fl.quiet[b] = i == n;
    }
    if (any_quiet) fl.counter = new_local(I64);
    fl.ctx.n = fl.todo.n = 0;
    count_turns(NONE);
    if (!g.case_of) { act(A_TREE, EVERY, 0, 0); run(); }
    else {
        int outer = 0;
        if (g.cs_active) {
            op2(BLOCK, VOID); open(C_SPILL, 0);
            if (fl.clean) {                     /* a call that is not being resumed runs through the tree */
                get(g.cs_resumed); op(I32_EQZ); op2(IF, VOID); open(C_IF, 0);
                act(A_CLOSE, 0, 0, 0);
                act(A_TREE, EVERY, 0, 0);
                run();
            }
            outer = 1;
        }
        op2(LOOP, VOID); open(C_DISPATCH, 0);
        for (k = 0; k < ncases; k++) { op2(BLOCK, VOID); open(C_CASE, 0); }
        get(g.pc); op(BR_TABLE); u(ncases);
        for (k = 0; k < ncases; k++) u(ncases - 1 - k);
        u(0);
        for (k = ncases - 1; k >= 0; k--) {
            op(END);
            fl.ctx.n = outer + 1 + k;
            if (fl.loop[cases[k]]) tree(cases[k], cases[k]); else straight(NONE, cases[k]);
            run();
        }
        op(END);
        if (g.cs_active) {
            op2(UNREACHABLE, END);
            emit_cs_store_locals();
            emit_default_value();
        }
    }
    if (g.f->res_vt) op(UNREACHABLE);           /* every path has returned; for the validator */
}

/* ---- setjmp validation (ISO C 7.13.1.1) */

typedef struct { int j; uint64_t *val, *flag; } Follow;

static int dst_reg(const Insn *x)               /* the register that x writes, or NONE */
{
    switch (x->op) {
    case O_ST: case O_RET: case O_JMP: case O_BNZ: case O_BZ: case O_COPY: case O_ARG: return NONE;
    }
    return !IS_MARKER(x->op) && x->nargs && x->a[0].kind == 'r' ? (int)x->a[0].v : NONE;
}
static int src_regs(const Insn *x, int *r)      /* the registers that x reads */
{
    int i = 1, end = x->nargs, n = 0;
    if (x->op == O_ST || x->op == O_COPY) { i = 0; end = 2; }
    else if (x->op == O_RET || x->op == O_BNZ || x->op == O_BZ || x->op == O_CLAIM) { i = 0; end = x->nargs ? 1 : 0; }
    else if (x->op == O_JMP || IS_MARKER(x->op)) end = 0;
    for (; i < end; i++) if (x->a[i].kind == 'r') r[n++] = x->a[i].v;
    return n;
}
#define DROP_REG(set, r) ((set)[(r) >> 6] &= ~((uint64_t)1 << ((r) & 63)))
static int empty(const uint64_t *set, int w) { while (w--) if (set[w]) return 0; return 1; }

/* setjmp may only be a whole expression statement, or the controlling expression of if/switch/while/do/for, alone, under
   `!`, or compared with an integer constant.  Anything else is UB and a compile error here: values computed before the
   setjmp would be live across it, or its value would be stored, computed with or passed on. */
static void check_setjmp(void)
{
    int w = max_reg / 64 + 1, n = g.nblocks, i, j, k, t, r[3], nr, changed = 1;
    uint64_t *use = ANEW(uint64_t, n * w), *defs = ANEW(uint64_t, n * w), *live = ANEW(uint64_t, n * w), *out = ANEW(uint64_t, w);
    ARRAY(Follow) work = { 0 }, seen = { 0 };
    for (k = 0; k < n; k++) {
        for (i = g.blocks[k].from; i < g.blocks[k].to; i++) {
            const Insn *x = body.v + i;
            for (nr = src_regs(x, r), j = 0; j < nr; j++) if (!HAS(defs + k * w, r[j])) ADD(use + k * w, r[j]);
            if (dst_reg(x) >= 0) ADD(defs + k * w, dst_reg(x));
        }
    }
    while (changed) {
        changed = 0;
        for (k = n - 1; k >= 0; k--) {
            memset(out, 0, w * 8);
            for (t = 0; t < g.blocks[k].n; t++)
                for (j = 0; j < w && g.blocks[k].next[t] >= 0; j++) out[j] |= live[g.blocks[k].next[t] * w + j];
            for (j = 0; j < w; j++) {
                uint64_t now = use[k * w + j] | (out[j] & ~defs[k * w + j]);
                if (now != live[k * w + j]) { live[k * w + j] = now; changed = 1; }
            }
        }
    }
    for (t = 0; t < g.nsites; t++) {
        const Insn *x = body.v + g.sites[t].insn;
        int dst = g.sites[t].dst.v;
        char where[40];
        Follow at;
        if (x->line) sprintf(where, "%d", x->line); else sprintf(where, "0x%llx", (unsigned long long)x->addr);
        k = g.block_of[g.sites[t].insn + 1];
        if (k < 0) memset(out, 0, w * 8); else memcpy(out, live + k * w, w * 8);
        DROP_REG(out, dst);
        if (!empty(out, w))
            fail("%s: setjmp inside an expression (%.*s): ISO C 7.13.1.1 allows it only as a whole controlling expression or "
                "statement (UB)", where, g.f->name.n, g.f->name.p);
        /* follow the value: copies, compares with a constant, branches */
        work.n = seen.n = 0;
        at.j = g.sites[t].insn + 1;
        at.val = ANEW(uint64_t, w); at.flag = ANEW(uint64_t, w);
        ADD(at.val, dst);
        PUSH(work) = at;
        while (work.n) {
            uint64_t *val, *flag;
            at = work.v[--work.n];
            if (at.j >= body.n) continue;
            for (i = 0; i < seen.n; i++)
                if (seen.v[i].j == at.j && !memcmp(seen.v[i].val, at.val, w * 8) && !memcmp(seen.v[i].flag, at.flag, w * 8)) break;
            if (i < seen.n) continue;
            PUSH(seen) = at;
            val = ANEW(uint64_t, w); flag = ANEW(uint64_t, w);
            memcpy(val, at.val, w * 8); memcpy(flag, at.flag, w * 8);
            for (j = at.j; !empty(val, w) || !empty(flag, w); j++) {
                int nused = 0, first_in_val = 0, d;
                x = body.v + j;
                nr = src_regs(x, r);
                d = dst_reg(x);
                for (i = 0; i < nr; i++) nused += HAS(val, r[i]) || HAS(flag, r[i]);
                if (nr) first_in_val = HAS(val, r[0]);
                if (d >= 0) { DROP_REG(val, d); DROP_REG(flag, d); }
                if (nused) {
                    const Arg *other = NULL;    /* the first operand that is not one of these registers */
                    for (i = 1; i < x->nargs && !other; i++) {
                        const Arg *a = x->a + i;
                        if (a->kind != 'r' || a->mem || !(a->v == (uint64_t)r[0] || (nr > 1 && a->v == (uint64_t)r[1]))) other = a;
                    }
                    if (x->op == O_MOV && nr == 1 && first_in_val) ADD(val, d);
                    else if (x->op >= O_EQ && x->op <= O_GE && !IS_FLOAT(x->ty) && nused == 1 && other && other->kind == '#') ADD(flag, d);
                    else if (x->op != O_BZ && x->op != O_BNZ)
                        fail("%s: setjmp whose value is used by `%.*s` (%.*s): ISO C 7.13.1.1 allows its value only as a controlling "
                            "expression, alone, under `!` or compared with an integer constant (UB)", where, insn_text(x).n, insn_text(x).p,
                            g.f->name.n, g.f->name.p);
                }
                if (!IS_JUMP(x->op) && x->op != O_RET && j + 1 < body.n && g.block_of[j + 1] == g.block_of[j]) continue;
                k = g.block_of[j];
                for (i = 0; i < g.blocks[k].n; i++) {
                    if (g.blocks[k].next[i] < 0) continue;
                    at.j = g.blocks[g.blocks[k].next[i]].from; at.val = val; at.flag = flag;
                    PUSH(work) = at;
                }
                break;
            }
        }
    }
    free(work.v);
    free(seen.v);
}

static void emit_return_value_local(const Arg *r)
{
    /* Return from the function with the value of r (used when a setjmp site is the last thing). */
    emit_epilogue();
    if (IS_FLOAT(g.f->result)) { push_float(r); if (g.f->result == T_F32) round_f32(); }
    else if (g.f->result) push_int(r, g.f->result);
    op(RETURN);
}

static void die(int kind, const Arg *a, const Arg *b, const Insn *x)
{
    /* Runtime diagnostic through the host, then trap.
       kind: 1 = VLA with <= 0 elements; 2 = VLA size does not fit; 3 = VLA out of memory; 4 = VLA left before longjmp. */
    i64c(kind);
    push_int(a, T_NONE);
    push_int(b, T_NONE);
    i64c(where_id(g.f, x)); op(CALL); u(m.die_idx); op(UNREACHABLE);
}

static void emit_vla_jump(const Insn *ins)
{
    /* longjmp resumes here: arrays alive at the setjmp must still be alive. target = env[24] (the VLA list saved by
       setjmp) */
    gget(G_LJ); op(I32_WRAP_I64); mem(I64_LOAD, 3, 24);
    set(g.vla_level);    /* the record id saved by setjmp (0: none) */
    lj_save_clear();
    get(g.vla_hs); set(g.vla_cur); i32c(0); set(g.vla_found); op2(BLOCK, VOID);
    op2(LOOP, VOID); get(g.vla_cur); op(I64_EQZ); op(BR_IF); u(1); get(g.vla_cur);
    op(I32_WRAP_I64); mem(I64_LOAD, 3, 32); get(g.vla_level); op(I64_EQ); op2(IF, VOID); i32c(1);
    set(g.vla_found); op(BR); u(2); op(END); get(g.vla_cur); op(I32_WRAP_I64);
    mem(I64_LOAD, 3, 0);
    set(g.vla_rec);    /* next record */
    if (m.free_idx >= 0) {
        get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 24); set(g.vla_tmp); get(g.vla_tmp);
        op(I64_EQZ); op(I32_EQZ); op2(IF, VOID); get(g.vla_tmp); op(CALL); u(m.free_idx);
        op(END); get(g.vla_cur); op(CALL); u(m.free_idx);
    }
    get(g.vla_rec); set(g.vla_cur); op(BR); u(0); op(END); op(END);
    /* no VLA alive at setjmp: all newer records were freed above */
    get(g.vla_level); op(I64_EQZ); op2(IF, VOID); i32c(1); set(g.vla_found); op(END);
    get(g.vla_found); op(I32_EQZ); op2(IF, VOID);
    die(4, &zero, &zero, ins);
    op(END); get(g.vla_cur); set(g.vla_hs);
    /* restore the stack pointer saved at setjmp; newer stack VLAs were freed above, and without this the stack
       would leak on every longjmp */
    if (g.lj_save >= 0) {
        get(g.lj_save); op(I32_WRAP_I64); mem(I64_LOAD, 3, 32); gset(G_SP);
    }
    lj_restore();
}

static void emit_setjmp(const Site *site)
{
    /* setjmp(env): write (activation, site id, frame base) into the jmp_buf and produce 0. A longjmp fills the
       module globals; the check after each call compares the activation and the site id and resumes here. */
    for (int off = 0; off <= 16; off += 8) {
        get(arg_i(0)); op(I32_WRAP_I64);
        if (off == 0) get(g.sj_act);
        else if (off == 8) i64c(site->id);
        else get(g.fb);
        mem(I64_STORE, 3, off);
    }
    if (g.track_vla && g.vla_hs >= 0) {
        /* remember the id of the newest VLA record alive at setjmp */
        i64c(0); set(g.vla_tmp); get(g.vla_hs); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID);
        get(g.vla_hs); op(I32_WRAP_I64); mem(I64_LOAD, 3, 32); set(g.vla_tmp); op(END);
        get(arg_i(0)); op(I32_WRAP_I64); get(g.vla_tmp); mem(I64_STORE, 3, 24);
    }
    get(arg_i(0)); op(I32_WRAP_I64); gget(G_SP); mem(I64_STORE, 3, 32); i64c(0);
    set(ilocal(&site->dst));
}

static void emit_lj_check(int i)
{
    /* If a longjmp is pending: resume at this function's matching setjmp site, or (no site here) unwind, returning
       a default value. */
    gget(G_LJ); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID);
    for (int n = 0; n < g.nsites; n++) {
        const Site *site = g.sites + n;
        gget(G_LJ); op(I32_WRAP_I64);
        mem(I64_LOAD, 3, 0);    /* env[0] == this activation */
        get(g.sj_act); op(I64_EQ); gget(G_LJ); op(I32_WRAP_I64);
        mem(I64_LOAD, 3, 8);    /* env[8] == this site */
        i64c(site->id); op(I64_EQ); op(I32_AND); op2(IF, VOID);
        if (g.track_vla) {
            emit_vla_jump(body.v + i);
        }
        gget(G_LJV); set(ilocal(&site->dst)); i64c(0); gset(G_LJ);
        if (site->block >= 0) { i32c(site->block); set(g.pc); op(BR); u(i + 2); }
        else { emit_return_value_local(&site->dst); }
        op(END);
    }
    /* a longjmp to a frame outside this function: unwind to the caller */
    emit_return_default();
    op(END);
}

/* ---- VLA / alloca helpers */
static void emit_vla_back(void);
static void emit_vla_resolve_marker(void)
{
    if (g.vla_marker < 0) return;
    get(g.vla_marker); op2(IF, VOID); get(g.vla_mark_token); set(g.vla_tmp);
    emit_vla_back();
    op(END);
}

static void emit_vla_goto(void)
{
    /* a goto does not free the arrays it may still need at its target: keep the list, remember the token, and
       resolve it at the next use. */
    get(g.vla_tmp); set(g.vla_level); get(g.vla_hs); set(g.vla_cur); op2(BLOCK, VOID);
    op2(LOOP, VOID); get(g.vla_cur); op(I64_EQZ); op(BR_IF); u(1); get(g.vla_cur);
    op(I32_WRAP_I64); mem(I64_LOAD, 3, 8); get(g.vla_tmp); op(I64_EQ); op2(IF, VOID);
    get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 16); set(g.vla_level); op(BR); u(2);
    op(END); get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 0); set(g.vla_cur); op(BR);
    u(0); op(END); op(END); get(g.vla_level); gset(G_SP); i32c(1); set(g.vla_marker);
    get(g.vla_tmp); set(g.vla_mark_token);
}

static void emit_vla_push_record(int array_local, int block_local, const Arg *a, const Insn *ins, int level_local)
{
    /* Push a VLA record [next, array, level, block, id] onto vla_hs. */
    i64c(40); op(CALL); u(m.malloc_idx); set(g.vla_cur); get(g.vla_cur); op(I64_EQZ);
    op2(IF, VOID);
    die(3, a + 1, &zero, ins);
    op(END);
    /* unique id: a freed record can be reallocated at the same address */
    gget(G_VLA_SEQ); i64c(1); op(I64_ADD); gset(G_VLA_SEQ); get(g.vla_cur); op(I32_WRAP_I64);
    get(g.vla_hs); mem(I64_STORE, 3, 0); get(g.vla_cur); op(I32_WRAP_I64); get(array_local);
    mem(I64_STORE, 3, 8); get(g.vla_cur); op(I32_WRAP_I64);
    if (level_local < 0) gget(G_SP);
    else get(level_local);
    mem(I64_STORE, 3, 16); get(g.vla_cur); op(I32_WRAP_I64);
    if (block_local < 0) i64c(0);
    else get(block_local);
    mem(I64_STORE, 3, 24); get(g.vla_cur); op(I32_WRAP_I64); gget(G_VLA_SEQ);
    mem(I64_STORE, 3, 32); get(g.vla_cur); set(g.vla_hs);
}

static void emit_vla(const Insn *ins)
{
    const Arg *a = ins->a;
    int align = a[2].v > 16 ? (int)a[2].v : 16;
    emit_vla_resolve_marker();
    /* p = (sp - n) & -align */
    gget(G_SP);
    push_int(a + 1, T_NONE);
    op(I64_SUB); i64c(-align); op(I64_AND); set(g.vla_tmp);
    if (m.malloc_idx < 0) {
        /* no allocator linked: stack only, like a fixed frame */
        get(g.vla_tmp); gget(G_SL); op(I64_LT_S); op2(IF, VOID); op2(UNREACHABLE, END); get(g.vla_tmp);
        gset(G_SP); set(g.vla_vp);
        return;
    }
    /* stack if n <= FRAME_LIMIT and p >= stack_limit */
    push_int(a + 1, T_NONE);
    i64c(FRAME_LIMIT); op(I64_LE_S); get(g.vla_tmp); gget(G_SL); op(I64_GE_S); op(I32_AND);
    op2(IF, VOID); gget(G_SP); set(g.vla_rec); get(g.vla_tmp); gset(G_SP); get(g.vla_tmp);
    set(g.vla_vp);
    if (g.track_vla) {
        emit_vla_push_record(g.vla_tmp, NONE, a, ins, g.vla_rec);
    }
    op(ELSE);
    /* heap: block = malloc(n + align) */
    push_int(a + 1, T_NONE);
    i64c(align); op(I64_ADD); op(CALL); u(m.malloc_idx);
    set(g.vla_rec);    /* block */
    get(g.vla_rec); op(I64_EQZ); op2(IF, VOID);
    die(3, a + 1, &zero, ins);
    op(END);
    /* p = (block + align - 1) & -align */
    get(g.vla_rec); i64c(align - 1); op(I64_ADD); i64c(-align); op(I64_AND); set(g.vla_tmp);
    get(g.vla_tmp); set(g.vla_vp);
    /* record: [next, array, level, block] */
    emit_vla_push_record(g.vla_vp, g.vla_rec, a, ins, NONE);
    op(END);
}

static void emit_vla_save(void)
{
    emit_vla_resolve_marker();
    gget(G_SP); set(g.vla_tmp);
    if (m.free_idx < 0) return;
    get(g.vla_hs); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID); get(g.vla_hs); op(I32_WRAP_I64);
    mem(I64_LOAD, 3, 16); gget(G_SP); op(I64_EQ); op2(IF, VOID); get(g.vla_hs); op(I32_WRAP_I64);
    mem(I64_LOAD, 3, 8); set(g.vla_tmp); op(END); op(END);
}

static void emit_vla_back(void)
{
    i32c(0); set(g.vla_marker);
    if (m.free_idx < 0) {
        get(g.vla_tmp); gset(G_SP);
        return;
    }
    /* find the array (or the saved sp) in the heap records */
    get(g.vla_tmp); set(g.vla_level); i32c(0); set(g.vla_found); get(g.vla_hs);
    set(g.vla_cur); op2(BLOCK, VOID); op2(LOOP, VOID); get(g.vla_cur); op(I64_EQZ); op(BR_IF);
    u(1); get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 8); get(g.vla_tmp); op(I64_EQ);
    op2(IF, VOID); get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 16); set(g.vla_level);
    i32c(1); set(g.vla_found); op(BR); u(2); op(END); get(g.vla_cur); op(I32_WRAP_I64);
    mem(I64_LOAD, 3, 0); set(g.vla_cur); op(BR); u(0); op(END); op(END);
    /* free the records newer than the target */
    op2(BLOCK, VOID); op2(LOOP, VOID); get(g.vla_hs); op(I64_EQZ); op(BR_IF); u(1);
    get(g.vla_found); op2(IF, VOID); get(g.vla_hs); op(I32_WRAP_I64); mem(I64_LOAD, 3, 8);
    get(g.vla_tmp); op(I64_EQ); op2(IF, VOID); op(BR); u(3); op(END); op(ELSE);
    get(g.vla_hs); op(I32_WRAP_I64); mem(I64_LOAD, 3, 16); get(g.vla_tmp); op(I64_GT_S);
    op2(IF, VOID); op(BR); u(3); op(END); op(END); get(g.vla_hs); set(g.vla_cur);
    get(g.vla_cur); op(I32_WRAP_I64); mem(I64_LOAD, 3, 0); set(g.vla_hs); get(g.vla_cur);
    op(I32_WRAP_I64); mem(I64_LOAD, 3, 24); op(CALL); u(m.free_idx); get(g.vla_cur);
    op(CALL); u(m.free_idx); op(BR); u(0); op(END); op(END); get(g.vla_level);
    gset(G_SP);
}

static void emit_alloca(void)
{
    if (m.malloc_idx < 0) {
        /* no allocator linked: stack only */
        gget(G_SP); get(arg_i(0)); op(I64_SUB); i64c(-16); op(I64_AND); set(g.alloc_cur);
        get(g.alloc_cur); gget(G_SL); op(I64_LT_S); op2(IF, VOID); op2(UNREACHABLE, END);
        get(g.alloc_cur); gset(G_SP); get(g.alloc_cur);
        return;
    }
    get(arg_i(0)); i64c(16); op(I64_ADD); op(CALL); u(m.malloc_idx);
    set(g.alloc_cur); get(g.alloc_cur); op(I64_EQZ); op2(IF, VOID); op2(UNREACHABLE, END);
    get(g.alloc_cur); op(I32_WRAP_I64); get(g.alloc_head); mem(I64_STORE, 3, 0);
    get(g.alloc_cur); set(g.alloc_head); get(g.alloc_cur); i64c(16); op(I64_ADD);
}

/* ---- instructions */
static void emit_f2i(const Insn *x)
{
    int d = x->ty2, bits = BITS(d), sign = SIGNED(d), t;
    int64_t lo = 0, hi = 0;                     /* for bits < 64 */
    push_float(x->a + 1);
    if (x->ty == T_F32) round_f32();
    t = cached(&g.tmp_float, F64);
    set(t);
    get(t);
    if (bits < 64) {
        lo = sign ? -((int64_t)1 << (bits - 1)) : 0;
        hi = ((int64_t)1 << (sign ? bits - 1 : bits)) - 1;
    }
    if (x->op == O_CVTSAT && bits == 64) op2(0xFC, sign ? 0x02 : 0x03);         /* i64.trunc_sat_f64 */
    else if (x->op == O_CVTSAT) {
        f64c(hi); op(F64_GT); op2(IF, I64); i64c(hi); op(ELSE); get(t); f64c(lo);
        op(F64_LT); op2(IF, I64); i64c(lo); op(ELSE); get(t); get(t); op(F64_NE); op2(IF, I64);
        i64c(0); op(ELSE); get(t); op(I64_TRUNC_F64_S);
        norm_int(d);
        op(END); op(END); op(END);
    } else if (bits == 64) op(sign ? I64_TRUNC_F64_S : I64_TRUNC_F64_U);        /* wasm traps when trunc(x) is out of range */
    else {
        f64c(lo - 1); op(F64_GT); get(t); f64c(hi + 1); op(F64_LT); op(I32_AND);
        op2(IF, I64); get(t); op(I64_TRUNC_F64_S);
        norm_int(d);
        op(ELSE); op(UNREACHABLE); op(END);
    }
    set(ilocal(x->a));
}

static void emit_cvt(const Insn *x)
{
    int from = x->ty, to = x->ty2;
    if (IS_FLOAT(from) && IS_FLOAT(to)) {
        push_float(x->a + 1);
        if (to == T_F32) round_f32();
        set_f(x->a);
    } else if (IS_FLOAT(from)) emit_f2i(x);
    else {
        push_int(x->a + 1, from);
        if (!IS_FLOAT(to)) { norm_int(to); set(ilocal(x->a)); return; }
        if (to == T_F64) op(from == T_U64 ? F64_CONVERT_I64_U : F64_CONVERT_I64_S);
        else { op(from == T_U64 ? F32_CONVERT_I64_U : F32_CONVERT_I64_S); op(F64_PROMOTE_F32); }
        set_f(x->a);
    }
}

static void memory_copy(int n) { i32c(n); op2(0xFC, 0x0A); op2(0, 0); }

static void store_result(const Insn *x)
{
    if (IS_FLOAT(x->ty)) set_f(x->a);
    else { norm_int(x->ty); set(ilocal(x->a)); }
}

static void emit_call(const Insn *x)
{
    const Call *call = calls.v + x->width;
    int k, res;                                 /* res: the type that the callee leaves, T_NONE for nothing */
    if (is_direct(x)) {
        const Func *f = func_at(x->a[1].v);
        for (k = 0; k < g.nsites; k++) if (g.sites[k].insn == g.insn_index) { emit_setjmp(g.sites + k); return; }
        if (is_alloca(x)) {
            emit_alloca();
            if (VOIDISH(x->ty)) op(DROP); else { norm_int(x->ty); set(ilocal(x->a)); }
            return;
        }
        if (!f) {                               /* a function of the host: a wasm import with the call site's signature */
            int im = find_import(x, call);
            if (im < 0) fail("%.*s: call to 0x%llx has no import", g.f->name.n, g.f->name.p, (unsigned long long)x->a[1].v);
            for (k = 0; k < call->n; k++) push_arg_local(body.v[call->args[k]].ty, k);
            op(CALL); u(im);
            if (!VOIDISH(x->ty)) store_result(x);
            return;
        }
        for (k = 0; k < f->nparams; k++) {
            if (k >= call->n || call->args[k] < 0)
                fail("%.*s: call to %.*s without arg #%d", g.f->name.n, g.f->name.p, f->name.n, f->name.p, k);
            push_arg_local(f->params[k].ty, k);
        }
        if (f->vararg) {
            const VaBlock *va = g.va + x->width;
            for (k = f->nparams; k < call->n; k++) {
                const Insn *arg;
                if (call->args[k] < 0) continue;
                arg = body.v + call->args[k];
                push_frame_addr(va->off + va->slots[k]);
                push_arg_local(arg->ty, k);
                if (IS_FLOAT(arg->ty)) { if (arg->ty == T_F32) round_f32(); mem(F64_STORE, 3, 0); }
                else if (arg->ty == T_BLOCK) { op(I32_WRAP_I64); memory_copy(arg->width); }
                else mem(I64_STORE, 3, 0);
            }
            /* zero sentinel after the last vararg: scanf knows where the argument list ends */
            push_frame_addr(va->off + va->sentinel);
            i64c(0); mem(I64_STORE, 3, 0);
            push_frame_ptr(va->off);
        }
        op(CALL); u(f->idx);
        res = f->result;
    } else {
        int sig = find_sig(x, call, 0);
        push_int(x->a + 1, T_NONE);
        for (k = 0; k < call->n; k++) if (call->args[k] >= 0) push_arg_local(body.v[call->args[k]].ty, k);
        op(CALL); u(m.sigs.v[sig].fidx);
        res = x->ty;
    }
    if (VOIDISH(x->ty)) { if (!VOIDISH(res)) op(DROP); return; }
    if (VOIDISH(res))
        fail("%.*s: call at 0x%llx returns %.*s but the callee returns nothing", g.f->name.n, g.f->name.p, (unsigned long long)x->addr,
            type_text(x).n, type_text(x).p);
    store_result(x);
}

static void emit_insn(const Insn *x)
{
    static const int f32_ops[] = { F32_ADD, F32_SUB, F32_MUL, F32_DIV }, f64_ops[] = { F64_ADD, F64_SUB, F64_MUL, F64_DIV };
    static const int f32_cmp[] = { F32_EQ, F32_NE, F32_LT, F32_LE, F32_GT, F32_GE };
    static const int f64_cmp[] = { F64_EQ, F64_NE, F64_LT, F64_LE, F64_GT, F64_GE };
    static const int i64_cmp[] = { I64_EQ, I64_NE, I64_LT_S, I64_LE_S, I64_GT_S, I64_GE_S, I64_LT_U, I64_LE_U, I64_GT_U, I64_GE_U };
    const Arg *a = x->a;
    int ty = x->ty, o = x->op, t, k;
    uint64_t off;
    if (IS_FLOAT(ty) && (o == O_ADD || o == O_SUB || o == O_MUL || o == O_DIV)) {
        k = o == O_DIV ? 3 : o - O_ADD;
        push_typed(ty, a + 1);
        push_typed(ty, a + 2);
        if (ty == T_F32) { op(f32_ops[k]); op(F64_PROMOTE_F32); } else op(f64_ops[k]);
        set_f(a);
        return;
    }
    if (IS_FLOAT(ty) && o >= O_EQ && o <= O_GE) {
        push_typed(ty, a + 1);
        push_typed(ty, a + 2);
        op(ty == T_F32 ? f32_cmp[o - O_EQ] : f64_cmp[o - O_EQ]);
        op(I64_EXTEND_I32_U); last.flag = HERE; set(ilocal(a));
        return;
    }
    if (o >= O_ADD && o <= O_UGE && IS_FLOAT(ty)) o = O_UNKNOWN;
    switch (o) {
    case O_JMP: case O_BNZ: case O_BZ: case O_CLAIM: case O_SWITCH: case O_SWDISP: case O_ENDSWITCH: case O_GOTO:
        return;
    case O_NORETURN: op(UNREACHABLE); return;
    case O_MOV:
        if (IS_FLOAT(ty)) { push_float(a + 1); set_f(a); }
        else { push_int(a + 1, a[1].kind == '#' ? ty : T_NONE); set(ilocal(a)); }
        return;
    case O_LD:
        off = push_addr(a + 1);
        if (a[0].kind == 's') {
            mem(I64_LOAD, 3, 0); set(g.vla_tmp);
            if (g.insn_index && body.v[g.insn_index - 1].op == O_GOTO) emit_vla_goto(); else emit_vla_back();
            return;
        }
        load(ty, off);
        if (IS_FLOAT(ty)) set_f(a); else set(ilocal(a));
        return;
    case O_ST:
        if (a[1].kind == 's') {
            t = g.insn_index && body.v[g.insn_index - 1].op == O_VLA;
            if (!t) emit_vla_save();
            push_addr(a);
            get(t ? g.vla_vp : g.vla_tmp); mem(I64_STORE, 3, 0);
            return;
        }
        off = push_addr(a);
        if (IS_FLOAT(ty)) push_float(a + 1);
        else { push_int(a + 1, T_NONE); if (!g.opt) norm_int(ty); }     /* the store itself keeps the low bits */
        store(ty, off);
        return;
    case O_VLASIZE:
        /* n <= 0 is UB (C11 6.7.6.2p5) */
        push_int(a + 1, T_NONE);
        i64c(0); op(I64_LE_S); op2(IF, VOID);
        die(1, a + 1, &zero, x);
        op(END);
        /* n * size must fit into a signed 64-bit offset */
        push_int(a + 1, T_NONE);
        push_int(a + 2, T_NONE);
        op(I64_MUL); i64c(63); op(I64_SHR_U); op(I64_EQZ); op(I32_EQZ); op2(IF, VOID);
        die(2, a + 1, a + 2, x);
        op(END);
        push_int(a + 1, T_NONE);
        push_int(a + 2, T_NONE);
        op(I64_MUL); set(ilocal(a));
        return;
    case O_VLA: emit_vla(x); return;
    case O_ADDR:
        if (a[1].kind == 'L') push_frame_ptr((int64_t)a[1].v);
        else if (a[1].kind == '$') i64c((int64_t)a[1].v);
        else fail("%.*s: bad address operand '%.*s'", g.f->name.n, g.f->name.p, arg_text(a + 1).n, arg_text(a + 1).p);
        set(ilocal(a));
        return;
    case O_COPY:
        push_int(a, T_NONE); op(I32_WRAP_I64);
        push_int(a + 1, T_NONE); op(I32_WRAP_I64);
        memory_copy(a[2].v);
        return;
    case O_VASTART: get(g.f->nw - 1); set(ilocal(a)); return;           /* the hidden va pointer is the last wasm parameter */
    case O_ARG:
        k = a[0].v;
        if (IS_FLOAT(ty)) { push_float(a + 1); if (ty == T_F32) round_f32(); op(I64_REINTERPRET_F64); }
        else push_int(a + 1, IS_INT(ty) ? ty : T_NONE);
        set(arg_i(k));
        return;
    case O_CALL: emit_call(x); return;
    case O_RET:
        emit_epilogue();
        if (x->nargs && IS_FLOAT(ty)) { push_float(a); if (ty == T_F32) round_f32(); }
        else if (x->nargs) push_int(a, IS_INT(ty) ? ty : T_NONE);
        op(RETURN);
        return;
    case O_ADD: case O_SUB: case O_MUL: case O_AND: case O_OR: case O_XOR: case O_SHL:
        push_int(a + 1, T_NONE);
        off = HERE;
        push_int(a + 2, T_NONE);
        if (o == O_SHL) { i64c(x->width - 1); op(I64_AND); }
        op(o == O_ADD ? I64_ADD : o == O_SUB ? I64_SUB : o == O_MUL ? I64_MUL : o == O_AND ? I64_AND : o == O_OR ? I64_OR
            : o == O_XOR ? I64_XOR : I64_SHL);
        if (g.opt && o == O_ADD && a[2].kind == '#' && a[2].v < (uint64_t)1 << 31) {
            last.plus_from = off; last.plus_to = HERE; last.plus = a[2].v;
        }
        set(ilocal(a));
        return;
    case O_SAR: case O_SHR:
        t = INT_TYPE(x->width, o == O_SAR);
        push_int(a + 1, t);
        push_int(a + 2, T_NONE);
        i64c(x->width - 1); op(I64_AND); op(o == O_SAR ? I64_SHR_S : I64_SHR_U);
        norm_int(t);
        set(ilocal(a));
        return;
    case O_DIV: case O_MOD:
        t = INT_TYPE(x->width, 1);
        if (x->width == 64) {                   /* INT64_MIN / -1 would trap */
            int t0 = cached(g.tmp, I64), t1 = cached(g.tmp + 1, I64);
            push_int(a + 1, t); set(t0);
            push_int(a + 2, t); set(t1);
            get(t1); i64c(-1); op(I64_EQ); op2(IF, I64);
            i64c(0);
            if (o == O_DIV) { get(t0); op(I64_SUB); }
            op(ELSE); get(t0); get(t1); op(o == O_DIV ? I64_DIV_S : I64_REM_S); op(END);
        } else {
            push_int(a + 1, t);
            push_int(a + 2, t);
            op(o == O_DIV ? I64_DIV_S : I64_REM_S);
        }
        set(ilocal(a));
        return;
    case O_UDIV: case O_UMOD:
        t = INT_TYPE(x->width, 0);
        push_int(a + 1, t);
        push_int(a + 2, t);
        op(o == O_UDIV ? I64_DIV_U : I64_REM_U);
        norm_int(t);
        set(ilocal(a));
        return;
    case O_EQ: case O_NE: case O_LT: case O_LE: case O_GT: case O_GE: case O_ULT: case O_ULE: case O_UGT: case O_UGE:
        t = INT_TYPE(x->width, o < O_ULT);
        push_int(a + 1, t);
        push_int(a + 2, t);
        op(i64_cmp[o - O_EQ]); op(I64_EXTEND_I32_U); last.flag = HERE; set(ilocal(a));
        return;
    case O_NEG: push_float(a + 1); op(F64_NEG); set_f(a); return;
    case O_CVT: case O_CVTSAT: emit_cvt(x); return;
    }
    fail("%.*s: unknown IR at 0x%llx: %.*s", g.f->name.n, g.f->name.p, (unsigned long long)x->addr, insn_text(x).n, insn_text(x).p);
}

static int is_data(const Section *x);
#include "wasmopt.h"

/* ---- compiling: how f begins goes to c, its body to machine, the types of its locals to local_types */
static Code machine = { .paged = 1 };
static void compile(const Func *f)
{
    Code *was = c;
    int i, k, has_alloca = 0, has_vla = 0;
    load_body(f);
    memset(&g, 0, sizeof g);
    g.f = f; g.need = f->need; g.cs_sp = g.budget = NONE;
    if (opts && opts[f - m.funcs.v].on) {
        w = opts + (f - m.funcs.v);
        prepare(f);
        index_calls();
        max_reg = w->nregs - 1;
        g.opt = 1; g.param_reg = w->param_reg;
    }
    last_reset(g.opt);
    g.nlocals = f->nw;
    local_types.n = 0;
    g.regs = ANEW(int, max_reg + 1);
    g.args = ANEW(int, max_arg + 1);
    g.fb = new_local(I64);
    g.sp0 = new_local(I64);
    g.pc = new_local(I32);
    for (i = 0; i < m.sites.n; i++)             /* the sites are in the order of the functions */
        if (m.sites.v[i].func == f - m.funcs.v && !g.nsites++) g.sites = m.sites.v + i;
    for (i = 0; i < body.n; i++) { has_alloca |= is_alloca(body.v + i); has_vla |= body.v[i].op == O_VLA; }
    g.sj_act = g.lj_save = g.entry_sp = g.heap_frame = g.vla_hs = g.vla_marker = g.alloc_head = g.cs_fp = g.cs_resumed = NONE;
    if (g.nsites) g.sj_act = new_local(I64);
    /* a local to hold a pending longjmp while cleanup calls free() with G_LJ cleared (otherwise free() itself sees the
       pending longjmp and unwinds after its first call) */
    if (m.has_sj && (m.needs_vla || m.has_alloca)) g.lj_save = new_local(I64);
    if (m.has_alloc) { g.entry_sp = new_local(I64); g.heap_frame = new_local(I64); }
    if (m.needs_vla) {
        g.vla_hs = new_local(I64); g.vla_vp = new_local(I64); g.vla_tmp = new_local(I64); g.vla_rec = new_local(I64);
        g.vla_level = new_local(I64); g.vla_found = new_local(I32); g.vla_cur = new_local(I64);
        g.vla_marker = new_local(I32); g.vla_mark_token = new_local(I64);
    }
    if (has_alloca) { g.alloc_head = new_local(I64); g.alloc_cur = new_local(I64); }
    /* arrays alive across setjmp must be tracked even when they fit on the stack */
    g.track_vla = g.nsites && has_vla;
    /* --yield-loops inserts a call on every loop back edge, so even a function without calls can suspend there */
    g.cs_active = m.copy_stack && (calls.n || m.yield_loops > 0);
    g.loops_yield = m.yield_loop_idx >= 0 && g.cs_active && !m.no_yield[f - m.funcs.v];
    if (g.cs_active) { g.cs_fp = new_local(I64); g.cs_resumed = new_local(I32); }
    build_blocks();
    check_vla_jumps();
    for (i = 0; i < g.nsites; i++) g.sites[i].block = g.block_of[g.sites[i].insn + 1];
    if (g.nsites) check_setjmp();
    layout_frame();
    if (g.opt && g.cs_active) {
        int suspends = calls.n;
        for (i = 0; i < g.nblocks; i++) for (k = 0; k < g.blocks[i].n; k++) suspends |= g.blocks[i].next[k] >= 0 && g.blocks[i].next[k] <= i;
        if (suspends) g.cs_sp = new_local(I64); else g.cs_active = 0;
    }
    if (g.cs_active) {
        /* the body first, then the restore/normal entry code in front of it */
        cs_preallocate_locals();
        c = &machine;
        if (g.opt) emit_structured(); else emit_machine();
        op(END);
        c = was;
        last_reset(g.opt);
        emit_cs_entry();
    } else {
        if (g.opt) c = &machine;                /* one piece of code: a value may stay on the stack between them */
        prologue();
        c = &machine;
        if (g.nblocks == 1 && !m.has_sj && !IS_JUMP(body.v[body.n - 1].op)) emit_block(0);
        else if (g.opt) emit_structured();
        else emit_machine();
        op(END);
        c = was;
    }
}

/* ---------------------------------------------------------------- what is not a function of the IR */

/* One dispatcher per signature of indirect calls: the first parameter is the target address, the rest are the arguments
   of the call.  It calls the matching wasm function directly; a variadic one gets its va block in the stack. */
static void build_thunk(const Sig *sig)
{
    int i, k, np = sig->t.np;
    const uint8_t *p = sig->t.p;
    for (i = 0; i < m.funcs.n; i++) {
        const Func *f = m.funcs.v + i;
        if (f->res_vt != sig->t.res) continue;
        get(0); i64c((int64_t)f->addr); op(I64_EQ); op2(IF, VOID);
        if (!f->vararg && f->nw == np && !memcmp(f->wparams, p, np)) {
            for (k = 0; k < np; k++) get(k + 1);
            op(CALL); u(f->idx); op(RETURN);
        } else if (f->vararg && np >= f->nparams && !memcmp(f->wparams, p, f->nparams)) {
            int extra = np - f->nparams, size = ((extra ? extra : 1) * 8 + 15) & ~15;
            gget(G_SP); i64c(size); op(I64_SUB); gset(G_SP);
            for (k = 0; k < extra; k++) {
                gget(G_SP); i64c(k * 8); op(I64_ADD); op(I32_WRAP_I64); get(1 + f->nparams + k);
                mem(p[f->nparams + k] == F64 ? F64_STORE : I64_STORE, 3, 0);
            }
            for (k = 0; k < f->nparams; k++) get(k + 1);
            gget(G_SP); op(CALL); u(f->idx); gget(G_SP); i64c(size); op(I64_ADD); gset(G_SP);
            op(RETURN);
        }
        op(END);
    }
    for (k = 0; k <= np; k++) get(k);
    op(CALL); u(sig->import); op(RETURN);
    if (m.fidx_unknown_idx >= 0) {
        get(0); op(CALL); u(m.fidx_unknown_idx);
        if (sig->t.res != I64) op(DROP);
        if (sig->t.res == F64) f64c(0);
        op(RETURN);
    } else op(UNREACHABLE);
    op(END);
}

/* __fidx: the address of a function -> its slot in the table */
static void build_fidx(void)
{
    int i;
    for (i = 0; i < m.funcs.n; i++) {
        get(0); i64c((int64_t)m.funcs.v[i].addr); op(I64_EQ); op2(IF, VOID); i32c(i); op(RETURN); op(END);
    }
    if (m.fidx_unknown_idx >= 0) { get(0); op(CALL); u(m.fidx_unknown_idx); op(I32_WRAP_I64); op(RETURN); }
    else op(UNREACHABLE);
    op(END);
}

static void build_start(const Func *entry, const Func *exit_hook)
{
    int k;
    if (!entry) i32c(1);
    else {
        for (k = 0; k < entry->nw; k++) if (entry->wparams[k] == F64) f64c(0); else i64c(0);
        op(CALL); u(entry->idx);
        if (entry->res_vt == I64) { op(I32_WRAP_I64); i32c(0xFF); op(I32_AND); }
        else { if (entry->res_vt == F64) op(DROP); i32c(0); }
    }
    if (exit_hook) { op(CALL); u(exit_hook->idx); }     /* a program with the C library flushes its stdio before returning */
    op(END);
}

/* ---- the section `wasmgen`: json.dumps(meta, sort_keys=True) of Python, ASCII only */

static void json(Str x)
{
    int i = 0, ch;
    op('"');
    while (i < x.n) {
        ch = utf8_next(x, &i);
        if (ch == '"' || ch == '\\') { op('\\'); op(ch); }
        else if (ch >= ' ' && ch < 0x7F) op(ch);
        else if (ch == '\n') text("\\n");
        else if (ch == '\r') text("\\r");
        else if (ch == '\t') text("\\t");
        else if (ch == '\f') text("\\f");
        else if (ch == '\b') text("\\b");
        else if (ch < 0x10000) textf("\\u%04x", ch);
        else textf("\\u%04x\\u%04x", 0xD800 + ((ch - 0x10000) >> 10), 0xDC00 + ((ch - 0x10000) & 0x3FF));
    }
    op('"');
}
static int by_pyname(const void *a, const void *b) { return by_bytes(m.funcs.v[*(const int *)a].pyname, m.funcs.v[*(const int *)b].pyname); }
static int by_hex(const void *a, const void *b)
{
    char x[20], y[20];
    sprintf(x, "%llx", (unsigned long long)m.cabi.v[*(const int *)a].addr);
    sprintf(y, "%llx", (unsigned long long)m.cabi.v[*(const int *)b].addr);
    return strcmp(x, y);
}
#define COMMA(i) if (i) text(", ")

typedef struct { uint64_t pages, stack_top, stack_limit, data_end, cs_base; } Layout;

static void metadata(const Layout *at, const Func *entry, const Func *exit_hook)
{
    int i, k, n, *order = xmalloc((m.funcs.n > m.cabi.n ? m.funcs.n : m.cabi.n) * sizeof(int));
    op('{');
    if (exit_hook) { text("\"atexit\": "); json(exit_hook->pyname); text(", "); }
    if (m.fidx_unknown_idx >= 0) {
        for (i = 0; i < m.cabi.n; i++) order[i] = i;
        qsort(order, m.cabi.n, sizeof(int), by_hex);
        text("\"cabi\": {");
        for (i = 0; i < m.cabi.n; i++) { COMMA(i); textf("\"0x%llx\": ", (unsigned long long)m.cabi.v[order[i]].addr); json(m.cabi.v[order[i]].name); }
        text("}, ");
    }
    if (m.copy_stack) {
        textf("\"copy_stack\": {\"base\": %llu, ", (unsigned long long)at->cs_base);
        text("\"exports\": {\"cur\": \"__cs_cur\", \"lj\": \"__cs_lj\", \"ljv\": \"__cs_ljv\", \"saved_top\": \"__cs_saved_top\", "
            "\"sl\": \"__cs_sl\", \"sp\": \"__cs_sp\", \"suspend\": \"__cs_suspend\", \"top\": \"__cs_top\", \"vla_seq\": \"__cs_vla_seq\"}, ");
        textf("\"size\": %d%s}, ", CS_SIZE, m.opt ? ", \"unwind\": \"return\"" : "");   /* frames are saved when a call returns suspended */
    }
    textf("\"data_end\": %llu, \"entry\": ", (unsigned long long)at->data_end);
    if (entry) json(entry->pyname); else text("null");
    text(", \"format\": 1, \"functions\": {");
    for (i = 0; i < m.funcs.n; i++) order[i] = i;
    qsort(order, m.funcs.n, sizeof(int), by_pyname);
    for (i = 0; i < m.funcs.n; i++) {
        const Func *f = m.funcs.v + order[i];
        COMMA(i);
        json(f->pyname);
        textf(": {\"addr\": %llu, \"params\": [", (unsigned long long)f->addr);
        for (k = 0; k < f->nparams; k++) { COMMA(k); json(cstr(type_names[f->params[k].ty])); }
        text("], \"result\": "); json(cstr(f->result ? type_names[f->result] : "void"));
        textf(", \"vararg\": %s, \"wasm_params\": [", f->vararg ? "true" : "false");
        for (k = 0; k < f->nw; k++) { COMMA(k); textf("%d", f->wparams[k]); }
        text("], \"wasm_result\": ");
        if (f->res_vt) textf("%d}", f->res_vt); else text("null}");
    }
    text("}, \"generator\": \"wasmmat\", \"imports\": [");
    for (i = 0; i < m.imports.n; i++) {
        const Import *im = m.imports.v + i;
        COMMA(i);
        text("{\"cfunc\": "); json(im->cfunc);
        text(", \"name\": "); json(im->name);
        text(", \"params\": [");
        for (k = 0; k < im->nparams; k++) { COMMA(k); json(im->params[k]); }
        text("], \"result\": "); json(im->result);
        op('}');
    }
    textf("], \"memory_pages\": %llu, \"pyvars\": [", (unsigned long long)at->pages);
    for (n = i = 0; i < elf.nsections; i++) if (is(elf.sections[i].name, ".pyvars")) { COMMA(n++); textf("%llu", (unsigned long long)elf.sections[i].addr); }
    text("], ");
    if (m.has_sj) {
        text("\"setjmp\": {\"env\": \"__lj_env\", \"sites\": [");
        for (i = 0; i < m.sites.n; i++) {
            COMMA(i);
            text("{\"dst\": "); json(m.sites.v[i].name);
            text(", \"function\": "); json(m.funcs.v[m.sites.v[i].func].pyname);
            textf(", \"id\": %d}", i);
        }
        text("], \"val\": \"__lj_val\"}, ");
    }
    textf("\"stack_limit\": %llu, ", (unsigned long long)at->stack_limit);
    textf("\"stack_top\": %llu", (unsigned long long)at->stack_top);
    if (m.where.n) text(", \"where\": [");
    for (i = 0; i < m.where.n; i++) {
        /* "file:line" is one string: the quote that closes the file is taken back */
        COMMA(i);
        json(m.where.v[i].file.n ? m.where.v[i].file : cstr("?"));
        c->n--;
        if (m.where.v[i].line) textf(":%d\"", m.where.v[i].line); else text(":?\"");
    }
    if (m.where.n) op(']');
    op('}');
    free(order);
}

/* ---- the file */

static FILE *out;
static void put(const void *p, size_t n) { if (n && fwrite(p, 1, n, out) != n) fail("cannot write: %s", strerror(errno)); }
static void section(int id, const Code *p, uint64_t more)       /* more: bytes of the section that follow p */
{
    Code head = { 0 }, *was = c;
    c = &head;
    op(id); u(p->n + more);
    c = was;
    put(head.b, head.n);
    put(p->b, p->n);
    free(head.b);
}

static Pieces code_section;
static void keep_function(const Code *decls, const Code *entry)     /* its body is in paged and machine */
{
    Code size = { 0 }, *was = c;
    c = &size;
    u(decls->n + entry->n + paged.size + machine.n);
    c = was;
    keep(&code_section, size.b, size.n);
    keep(&code_section, decls->b, decls->n);
    keep(&code_section, entry->b, entry->n);
    if (paged.first) {
        code_section.last->next = paged.first;
        code_section.last = paged.last;
        code_section.size += paged.size;
        memset(&paged, 0, sizeof paged);
    }
    keep(&code_section, machine.b, machine.n);
    machine.n = 0;
    free(size.b);
}

static void export(const char *name, int kind, int idx) { str(cstr(name)); op(kind); u(idx); }

static int is_data(const Section *x)
{
    static const char *const others[] = { ".interp", ".dyn", ".hash", ".gnu", ".rela" };
    int i;
    if (!(x->flags & SHF_ALLOC) || x->flags & SHF_EXECINSTR || !x->addr) return 0;
    for (i = 0; i < 5; i++) if (starts(x->name, others[i])) return 0;
    return 1;
}

static void materialize(const char *out_name)
{
    Code sec = { 0 }, code = { 0 }, decls = { 0 };
    const Func *entry = NULL, *exit_hook = NULL;
    Layout at;
    int i, k, start_idx, start_tidx, fidx_tidx = 0, nchunks = 0;
    static const uint8_t i64[1] = { I64 };

    read_elf();
    for (i = 0; i < elf.nsections; i++) {
        const Section *x = elf.sections + i;
        if (x->flags & SHF_EXECINSTR && x->type == 1) scan_text(x);
        if (is(x->name, ".pycabi")) {
            Str raw = contents(x);
            int from = 0, z;
            while (from < raw.n) {
                z = find(sub(raw, from, raw.n), 0);
                z = z < 0 ? raw.n : from + z;
                if (z > from) { Cabi *y = &PUSH(m.cabi); y->addr = x->addr + from; y->name = sub(raw, from, z); check_utf8(y->name); }
                from = z + 1;
            }
        }
    }
    m.by_addr = xmalloc(m.funcs.n * sizeof(int));
    for (i = 0; i < m.funcs.n; i++) m.by_addr[i] = i;
    qsort(m.by_addr, m.funcs.n, sizeof(int), cmp_addr);
    name_functions();
    if (m.opt) optimize();
    /* imports first: they take the first function indices */
    collect();
    for (i = 0; i < m.funcs.n; i++) {
        Func *f = m.funcs.v + i;
        if (f->bad_result) {
            const char *a = type_names[f->result], *b = type_names[(int)f->bad_result];
            fail("%.*s: functions returning several types (['%s', '%s']) are not supported in wasm", f->name.n, f->name.p,
                strcmp(a, b) < 0 ? a : b, strcmp(a, b) < 0 ? b : a);
        }
        f->idx = m.imports.n + i;
        f->nw = f->nparams + f->vararg;
        f->wparams = xmalloc(f->nw);
        for (k = 0; k < f->nparams; k++) f->wparams[k] = valtype(f->params[k].ty);
        if (f->vararg) f->wparams[k] = I64;
        f->res_vt = f->result ? valtype(f->result) : 0;
        f->tidx = intern_type(f->nw, f->wparams, f->res_vt);
        if (f->addr == elf.entry) entry = f;
        else if (is(f->name, "__wasmgen_atexit") && !f->nw && !f->res_vt) exit_hook = f;
    }
    if (m.has_alloc)
        for (i = 0; i < m.funcs.n; i++) {
            if (is(m.funcs.v[i].name, "malloc")) m.malloc_idx = m.funcs.v[i].idx;
            else if (is(m.funcs.v[i].name, "free")) m.free_idx = m.funcs.v[i].idx;
        }
    m.no_yield = check(calloc(m.funcs.n + 1, 1));
    if (m.yield_loop_idx >= 0) hidden_callees();
    if (m.has_indirect) fidx_tidx = intern_type(1, i64, I32);
    start_idx = m.imports.n + m.funcs.n + m.has_indirect;
    start_tidx = intern_type(0, i64, I32);
    for (i = 0; i < m.sigs.n; i++) { intern_target(m.sigs.v + i); m.sigs.v[i].fidx = start_idx++; }

    /* ---- the code */
    c = &code;
    for (i = 0; i < m.funcs.n; i++) {
        int runs = 0, from;
        compile(m.funcs.v + i);
        c = &decls;
        c->n = 0;
        for (k = 0; k < local_types.n; k++) runs += !k || local_types.v[k] != local_types.v[k - 1];
        u(runs);
        for (k = 0; k < local_types.n; k = from) {
            for (from = k; from < local_types.n && local_types.v[from] == local_types.v[k]; from++) {}
            u(from - k); op(local_types.v[k]);
        }
        c = &code;
        keep_function(&decls, &code);
        c->n = 0;
    }
    c = &decls; c->n = 0; u(0);                 /* the rest have no locals */
    c = &code;
    if (m.has_indirect) { build_fidx(); keep_function(&decls, &code); c->n = 0; }
    for (i = 0; i < m.sigs.n; i++) { build_thunk(m.sigs.v + i); keep_function(&decls, &code); c->n = 0; }
    build_start(entry, exit_hook);
    keep_function(&decls, &code);
    c->n = 0;

    /* ---- the memory */
    at.data_end = 0;
    for (i = 0; i < elf.nsections; i++) {
        const Section *x = elf.sections + i;
        if (!is_data(x)) continue;
        if (x->addr + x->size > at.data_end) at.data_end = x->addr + x->size;
        nchunks += x->type == 1 && x->size;
    }
    at.stack_limit = (at.data_end + PAGE - 1) / PAGE * PAGE;
    at.stack_top = at.stack_limit + m.stack_size;
    at.cs_base = (at.stack_top + 15) / 16 * 16;
    at.pages = ((m.copy_stack ? at.cs_base + CS_SIZE : at.stack_top) + PAGE - 1) / PAGE;

    /* ---- the sections */
    out = fopen(out_name, "wb");
    if (!out) fail("cannot open %s: %s", out_name, strerror(errno));
    put("\0asm\1\0\0\0", 8);
    c = &sec;
#define SECTION(id) section(id, &sec, 0); sec.n = 0
    u(m.types.n);
    for (i = 0; i < m.types.n; i++) {
        const Type *t = m.types.v + i;
        op(0x60); u(t->np); bytes(t->p, t->np); u(t->res != 0); if (t->res) op(t->res);
    }
    SECTION(1);
    if (m.imports.n) {
        u(m.imports.n);
        for (i = 0; i < m.imports.n; i++) { str(cstr("env")); str(m.imports.v[i].name); op(0); u(m.imports.v[i].tidx); }
        SECTION(2);
    }
    u(m.funcs.n + m.has_indirect + m.sigs.n + 1);
    for (i = 0; i < m.funcs.n; i++) u(m.funcs.v[i].tidx);
    if (m.has_indirect) u(fidx_tidx);
    for (i = 0; i < m.sigs.n; i++) u(intern_target(m.sigs.v + i));
    u(start_tidx);
    SECTION(3);
    if (m.has_indirect) { u(1); op2(FUNCREF, 0); u(m.funcs.n); SECTION(4); }    /* the table */
    u(1); op(0); u(at.pages);
    SECTION(5);
    {   /* globals */
        uint64_t init[G_LOOP_BUDGET + 1] = { at.stack_top, at.stack_limit };
        int n = 2;
        if (m.has_sj) n = G_LJV + 1;
        if (m.needs_vla) n = G_VLA_SEQ + 1;
        if (m.copy_stack) {
            n = G_CS_SUSP + 1;
            init[G_CS_TOP] = init[G_CS_SAVED_TOP] = at.cs_base;
            if (m.yield_loops > 0) init[n++] = m.yield_loops;
        }
        u(n);
        for (i = 0; i < n; i++) { op2(I64, 1); i64c((int64_t)init[i]); op(END); }
        SECTION(6);
    }
    u(m.funcs.n + 2 + 2 * m.has_sj + 9 * m.copy_stack);
    for (i = 0; i < m.funcs.n; i++) { str(m.funcs.v[i].pyname); op(0); u(m.funcs.v[i].idx); }
    export("_start", 0, start_idx); export("memory", 2, 0);
    if (m.has_sj) { export("__lj_env", 3, G_LJ); export("__lj_val", 3, G_LJV); }
    if (m.copy_stack) {
        export("__cs_top", 3, G_CS_TOP); export("__cs_cur", 3, G_CS_CUR);
        export("__cs_saved_top", 3, G_CS_SAVED_TOP); export("__cs_suspend", 3, G_CS_SUSP);
        /* exported so that a forked child can copy the parent's wasm globals */
        export("__cs_sp", 3, G_SP); export("__cs_sl", 3, G_SL); export("__cs_lj", 3, G_LJ); export("__cs_ljv", 3, G_LJV);
        export("__cs_vla_seq", 3, G_VLA_SEQ);
    }
    SECTION(7);
    if (m.has_indirect) {                       /* what the table holds */
        u(1); u(0); i32c(0); op(END); u(m.funcs.n);
        for (i = 0; i < m.funcs.n; i++) u(m.funcs.v[i].idx);
        SECTION(9);
    }
    u(m.funcs.n + m.has_indirect + m.sigs.n + 1);
    section(10, &sec, code_section.size);
    sec.n = 0;
    while (code_section.first) { Piece *p = code_section.first; put(p->b, p->n); code_section.first = p->next; free(p); }
    if (nchunks) {
        uint64_t size = 0;
        int pass;
        for (pass = 0; pass < 2; pass++) {      /* the size of the section, then the section */
            if (pass) { Code none = { 0 }; section(11, &none, size); }
            u(nchunks);
            if (pass) put(sec.b, sec.n); else size += sec.n;
            sec.n = 0;
            for (i = 0; i < elf.nsections; i++) {
                const Section *x = elf.sections + i;
                if (!is_data(x) || x->type != 1 || !x->size) continue;
                u(0); i32c((int64_t)x->addr); op(END); u(x->size);
                if (pass) { put(sec.b, sec.n); put(contents(x).p, x->size); } else size += sec.n + x->size;
                sec.n = 0;
            }
        }
    }
    str(cstr("wasmgen"));
    metadata(&at, entry, exit_hook);
    SECTION(0);
    if (fclose(out)) fail("cannot write %s: %s", out_name, strerror(errno));
}

static void usage(void)
{
    fprintf(stderr, "usage: wasmmat prog.elf -o prog.wasm [-O1] [--stack N] [--copy-stack] [--yield-loops N]\n");
    exit(2);
}
static int64_t number(const char *x)
{
    char *end;
    int64_t v = x ? strtoll(x, &end, 10) : 0;
    if (!x || !*x || *end) usage();
    return v;
}

int main(int argc, char **argv)
{
    const char *out_name = NULL;
    FILE *in;
    long size;
    int i;
    m.stack_size = STACK_SIZE;
    for (i = 1; i < argc; i++) {
        const char *a = argv[i];
        if (!strcmp(a, "-o")) { if (++i < argc) out_name = argv[i]; }
        else if (!strcmp(a, "-O1")) m.opt = 1;
        else if (!strcmp(a, "--copy-stack")) m.copy_stack = 1;
        else if (!strcmp(a, "--stack")) { i++; m.stack_size = number(i < argc ? argv[i] : NULL); }
        else if (!strcmp(a, "--yield-loops")) { i++; m.yield_loops = number(i < argc ? argv[i] : NULL); }
        else if (a[0] == '-' || elf_name) usage();
        else elf_name = a;
    }
    if (!elf_name || !out_name) usage();
    in = fopen(elf_name, "rb");
    if (!in || fseek(in, 0, SEEK_END)) fail("%s", strerror(errno));
    size = ftell(in);
    if (size < 0 || fseek(in, 0, SEEK_SET)) fail("%s", strerror(errno));
    elf.size = size;
    elf.data = xmalloc(size);
    if (fread((void *)elf.data, 1, size, in) != (size_t)size) fail("cannot read the file");
    fclose(in);
    text_base = (const char *)elf.data;
    materialize(out_name);
    return 0;
}
