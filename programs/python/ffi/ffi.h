/* What the module _ctypes takes from libffi.  Types, sizes and memory of ctypes work in full.  There is no library to load
   here, so ffi_call knows only the shapes of the few functions in C that ctypes itself calls: memmove, memset, string_at,
   wstring_at, cast. */
#ifndef VOS_FFI_H
#define VOS_FFI_H
#include <stddef.h>
#include <stdint.h>
#undef alloca
#define alloca __builtin_alloca
typedef unsigned long ffi_arg;
typedef long ffi_sarg;
typedef enum { FFI_OK, FFI_BAD_TYPEDEF, FFI_BAD_ABI } ffi_status;
typedef enum { FFI_DEFAULT_ABI = 1 } ffi_abi;
typedef struct _ffi_type { size_t size; unsigned short alignment, type; struct _ffi_type **elements; } ffi_type;
enum { FFI_TYPE_VOID, FFI_TYPE_INT, FFI_TYPE_FLOAT, FFI_TYPE_DOUBLE, FFI_TYPE_LONGDOUBLE, FFI_TYPE_UINT8, FFI_TYPE_SINT8,
       FFI_TYPE_UINT16, FFI_TYPE_SINT16, FFI_TYPE_UINT32, FFI_TYPE_SINT32, FFI_TYPE_UINT64, FFI_TYPE_SINT64,
       FFI_TYPE_STRUCT, FFI_TYPE_POINTER };
extern ffi_type ffi_type_void, ffi_type_uint8, ffi_type_sint8, ffi_type_uint16, ffi_type_sint16, ffi_type_uint32,
       ffi_type_sint32, ffi_type_uint64, ffi_type_sint64, ffi_type_float, ffi_type_double, ffi_type_longdouble, ffi_type_pointer;
#define ffi_type_uchar ffi_type_uint8
#define ffi_type_schar ffi_type_sint8
#define ffi_type_ushort ffi_type_uint16
#define ffi_type_sshort ffi_type_sint16
#define ffi_type_uint ffi_type_uint32
#define ffi_type_sint ffi_type_sint32
#define ffi_type_ulong ffi_type_uint64
#define ffi_type_slong ffi_type_sint64
typedef struct { ffi_abi abi; unsigned nargs; ffi_type **arg_types, *rtype; int shape; } ffi_cif;
typedef struct { ffi_cif *cif; } ffi_closure;
#define FFI_FN(f) ((void (*)(void))f)
ffi_status ffi_prep_cif(ffi_cif *cif, ffi_abi abi, unsigned nargs, ffi_type *rtype, ffi_type **atypes);
void ffi_call(ffi_cif *cif, void (*fn)(void), void *rvalue, void **avalue);
void *ffi_closure_alloc(size_t size, void **code);
void ffi_closure_free(void *);
ffi_status ffi_prep_closure_loc(ffi_closure *, ffi_cif *, void (*)(ffi_cif *, void *, void **, void *), void *, void *);
#define ffi_prep_closure(c, cif, f, data) ffi_prep_closure_loc(c, cif, f, data, c)
#endif
