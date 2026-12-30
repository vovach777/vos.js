#ifndef VOS_ENDIAN_H
#define VOS_ENDIAN_H
#include <stdint.h>
#define __LITTLE_ENDIAN 1234
#define __BIG_ENDIAN 4321
#define __BYTE_ORDER __LITTLE_ENDIAN
#define LITTLE_ENDIAN __LITTLE_ENDIAN
#define BIG_ENDIAN __BIG_ENDIAN
#define BYTE_ORDER __BYTE_ORDER
#define htole16(x) ((uint16_t)(x))
#define htole32(x) ((uint32_t)(x))
#define htole64(x) ((uint64_t)(x))
#define le16toh(x) ((uint16_t)(x))
#define le32toh(x) ((uint32_t)(x))
#define le64toh(x) ((uint64_t)(x))
/* py-tcc has no __builtin_bswap */
static inline uint16_t __vos_bswap16(uint16_t x) { return x >> 8 | x << 8; }
static inline uint32_t __vos_bswap32(uint32_t x) { x = (x & 0xff00ff) << 8 | x >> 8 & 0xff00ff; return x << 16 | x >> 16; }
static inline uint64_t __vos_bswap64(uint64_t x) { return (uint64_t)__vos_bswap32(x) << 32 | __vos_bswap32(x >> 32); }
#define htobe16(x) __vos_bswap16(x)
#define htobe32(x) __vos_bswap32(x)
#define htobe64(x) __vos_bswap64(x)
#define be16toh(x) __vos_bswap16(x)
#define be32toh(x) __vos_bswap32(x)
#define be64toh(x) __vos_bswap64(x)
#endif
