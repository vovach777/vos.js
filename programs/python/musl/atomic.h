static inline int a_clz_64(uint64_t x) { int n = 0; for (; !(x >> 63); x <<= 1) n++; return n; }
