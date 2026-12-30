#ifndef VOS_MATH_H
#define VOS_MATH_H
#include_next <math.h>
#define FP_NAN 0
#define FP_INFINITE 1
#define FP_ZERO 2
#define FP_SUBNORMAL 3
#define FP_NORMAL 4
/* CPython asks these of double only */
static inline unsigned long __vos_bits(double x) { union { double d; unsigned long u; } v = { x }; return v.u; }
#define isnan(x) ((__vos_bits(x) & 0x7fffffffffffffffUL) > 0x7ff0000000000000UL)
#define isinf(x) ((__vos_bits(x) & 0x7fffffffffffffffUL) == 0x7ff0000000000000UL)
#define isfinite(x) ((__vos_bits(x) & 0x7ff0000000000000UL) != 0x7ff0000000000000UL)
#define signbit(x) ((int)(__vos_bits(x) >> 63))
typedef double double_t;
double acosh(double), asinh(double), atanh(double), erf(double), erfc(double), nextafter(double, double), fma(double, double, double), remquo(double, double, int *);
#endif
