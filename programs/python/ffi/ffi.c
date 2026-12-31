/* see ffi.h */
#include <stdio.h>
#include <stdlib.h>
#include "dlfcn.h"
#include "ffi.h"

#define T(name, c, id) ffi_type ffi_type_##name = { sizeof(c), _Alignof(c), id, NULL }
ffi_type ffi_type_void = { 1, 1, FFI_TYPE_VOID, NULL };
T(uint8, uint8_t, FFI_TYPE_UINT8);      T(sint8, int8_t, FFI_TYPE_SINT8);
T(uint16, uint16_t, FFI_TYPE_UINT16);   T(sint16, int16_t, FFI_TYPE_SINT16);
T(uint32, uint32_t, FFI_TYPE_UINT32);   T(sint32, int32_t, FFI_TYPE_SINT32);
T(uint64, uint64_t, FFI_TYPE_UINT64);   T(sint64, int64_t, FFI_TYPE_SINT64);
T(float, float, FFI_TYPE_FLOAT);        T(double, double, FFI_TYPE_DOUBLE);
T(longdouble, long double, FFI_TYPE_LONGDOUBLE);
T(pointer, void *, FFI_TYPE_POINTER);

/* wasm checks the type of a function at the call, so each shape is a call of its own: 4 is an int, 8 a long or a pointer */
enum { S_888 = 1, S_848, S_84 };
static int width(ffi_type *t)
{
    if (t->type == FFI_TYPE_POINTER || t->type == FFI_TYPE_UINT64 || t->type == FFI_TYPE_SINT64) return 8;
    return t->type == FFI_TYPE_UINT32 || t->type == FFI_TYPE_SINT32 ? 4 : 0;
}
ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned nargs, ffi_type *rtype, ffi_type **atypes)
{
    unsigned i;
    int s = 0;
    for (i = 0; i < nargs && i < 4; i++) s = s * 10 + width(atypes[i]);
    cif->abi = abi; cif->nargs = nargs; cif->rtype = rtype; cif->arg_types = atypes;
    cif->shape = width(rtype) != 8 ? 0 : s == 888 ? S_888 : s == 848 ? S_848 : s == 84 ? S_84 : 0;
    return cif->shape ? FFI_OK : FFI_BAD_TYPEDEF;
}
void ffi_call(ffi_cif *cif, void (*fn)(void), void *rvalue, void **v)
{
    long r;
#define L(i) (*(long *)v[i])
#define I(i) (*(int *)v[i])
    if (cif->shape == S_888) r = ((long (*)(long, long, long))fn)(L(0), L(1), L(2));
    else if (cif->shape == S_848) r = ((long (*)(long, int, long))fn)(L(0), I(1), L(2));
    else r = ((long (*)(long, int))fn)(L(0), I(1));
    *(long *)rvalue = r;
}
/* a Python function as a pointer for C: nobody could call it */
void *ffi_closure_alloc(size_t size, void **code) { return *code = calloc(1, size); }
void ffi_closure_free(void *p) { free(p); }
ffi_status ffi_prep_closure_loc(ffi_closure *c, ffi_cif *cif, void (*f)(ffi_cif *, void *, void **, void *), void *data, void *code)
{
    return FFI_BAD_ABI;
}

static char message[200];
static int failed;
static void *no(const char *what, const char *name)
{
    snprintf(message, sizeof message, "%.120s: %s, there are no shared libraries in vos.js", name, what);
    failed = 1;
    return NULL;
}
void *dlopen(const char *name, int mode) { static int self; return name ? no("cannot open", name) : &self; }
void *dlsym(void *lib, const char *name) { return no("no such function", name); }
int dlclose(void *lib) { return 0; }
char *dlerror(void) { char *m = failed ? message : NULL; failed = 0; return m; }

/* c_longdouble: clang has 128 bits there and calls its library to go to double and back */
typedef unsigned __int128 u128;
long double __extenddftf2(double x)
{
    union { double d; uint64_t u; } a = { x };
    union { long double q; u128 u; } r;
    uint64_t m = a.u << 12 >> 12;
    int e = a.u >> 52 & 2047;
    if (!e && m) { int z = __builtin_clzl(m) - 11; m = m << z & ~(1UL << 52); e = 1 - z; }     /* a denormal */
    else if (!e) e = -15360;                            /* zero */
    r.u = (u128)(a.u >> 63) << 127 | (u128)(e == 2047 ? 32767 : e + 15360) << 112 | (u128)m << 60;
    return r.q;
}
double __trunctfdf2(long double x)
{
    union { long double q; u128 u; } a = { x };
    union { double d; uint64_t u; } r;
    uint64_t sign = (uint64_t)(a.u >> 127) << 63;
    int e = (int)(a.u >> 112 & 32767) - 15360, cut = 60;
    u128 m = a.u << 16 >> 16;
    const uint64_t half = 1UL << 63;
    uint64_t hi, lo, rest, more;                        /* shifts of 128 bits by a variable would be calls again */
    if (e == 32767 - 15360) { r.u = sign | 2047UL << 52 | (m ? 1UL << 51 | (uint64_t)(m >> 60) : 0); return r.d; }
    if (e >= 2047) { r.u = sign | 2047UL << 52; return r.d; }
    if (e <= 0) {                                       /* a denormal double, or nothing of it */
        if (e < -53) { r.u = sign; return r.d; }
        m |= (u128)1 << 112; cut += 1 - e; e = 0;
    }
    hi = m >> 64; lo = m;
    if (cut < 64) { rest = lo << (64 - cut); more = 0; lo = hi << (64 - cut) | lo >> cut; }
    else if (cut == 64) { rest = lo; more = 0; lo = hi; }
    else { rest = hi << (128 - cut); more = lo; lo = hi >> (cut - 64); }
    r.u = sign | ((uint64_t)e << 52) + lo;
    if (rest > half || rest == half && (more || (r.u & 1))) r.u++;              /* to the nearest, ties to even */
    return r.d;
}
