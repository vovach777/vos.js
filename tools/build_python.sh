#!/bin/sh
# Builds python3 for the machine: CPython 3.12.8 by clang into wasm, no Emscripten.
#
#   tools/build_python.sh [WORK]     WORK: a folder for sources and objects, build/ by default
#
# Makes WORK/python3.vwpk; a published one lies in the repository vos-packages, python3/VERSION/.
# Needed: git, curl, tar, patch, make, gcc, python3 (3.12 or newer), clang with wasm-ld and llvm-ar (18 was used,
# CLANG=, LLVM_AR=), wasm-opt of binaryen (134 was used, WASM_OPT=).  TINYCC=folder: a checkout of vovach777/tinycc,
# branch wasm, instead of a clone: its library for C is here.
# VERSION=3.12.8-N: N grows with each build that is published.
# HEAP_MB=256: how far the memory for objects may grow.  START_MB=32: the whole memory of a python3 that just started.
# VOS_PERIOD=N: how many turns the interpreter makes before other processes and Ctrl-C get their turn (200000).
set -eu
top=$(cd "$(dirname "$0")/.." && pwd)
here=$top/programs/python
mkdir -p "${1:-$top/build}"; WORK=$(cd "${1:-$top/build}" && pwd)
TINYCC_COMMIT=6488718f0c933607f7e6968a4332fac8932c9f43
JOBS=${JOBS:-$(nproc 2>/dev/null || echo 2)}
say() { echo "== $*"; }

fetch() {   # file sha256 url...: the first url that gives the right file
    f=$WORK/src/$1; sum=$2; shift 2; mkdir -p "$WORK/src"
    for u in "$@"; do
        [ -f "$f" ] && break
        curl -fsSL -o "$f.part" "$u" && mv "$f.part" "$f" || echo "no answer: $u"
    done
    echo "$sum  $f" | sha256sum -c --quiet
}
fetch musl-1.2.6.tar.gz d585fd3b613c66151fc3249e8ed44f77020cb5e6c1e635a616d3f9f82460512a \
    https://musl.libc.org/releases/musl-1.2.6.tar.gz \
    http://archive.ubuntu.com/ubuntu/pool/universe/m/musl/musl_1.2.6.orig.tar.gz
fetch zlib-1.3.1.tar.gz 9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23 \
    https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz
fetch sqlite-amalgamation-3520000.zip 45d0fea15971dd1300e5b509f48ca134621e10d9297713b64618fbca21b325fa \
    https://sqlite.org/2026/sqlite-amalgamation-3520000.zip
fetch bzip2-1.0.8.tar.gz ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269 \
    https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz

if [ -z "${TINYCC:-}" ]; then
    TINYCC=$WORK/tinycc
    [ -d "$TINYCC" ] || git clone -q -b wasm https://github.com/vovach777/tinycc "$TINYCC"
    git -C "$TINYCC" checkout -q "$TINYCC_COMMIT"
fi
TINYCC=$(cd "$TINYCC" && pwd)
# fixes that are not in the branch yet
fix() { grep -q "$1" "$TINYCC/$2" || patch -s -p1 -d "$TINYCC" < "$top/programs/$3"; }
fix 'SEEK_CUR counts from' lib/wasm/wasm_libc.c wasm-libc-stdio.patch
fix 'ifndef HEAP_SIZE' lib/wasm/wasm_libc.c wasm-libc-heap.patch
fix 'bins_used' lib/wasm/wasm_libc.c wasm-libc-bins.patch
fix 'HEAP_GROWS' lib/wasm/wasm_libc.c wasm-libc-grow.patch

export PY_TCC=$TINYCC VOS_LIBC=$WORK/python-libc
CC=$here/cc
export CLANG=${CLANG:-clang}
AR=${LLVM_AR:-llvm-ar}
C=$here/clang

say "C library: the port, parts of musl, zlib, bzip2, SQLite"
rm -rf "$VOS_LIBC"; mkdir -p "$VOS_LIBC/o" "$VOS_LIBC/zlib" "$VOS_LIBC/bz2"
[ -d "$WORK/musl-1.2.6" ] || tar --no-same-owner -xf "$WORK/src/musl-1.2.6.tar.gz" -C "$WORK"
[ -d "$WORK/zlib-1.3.1" ] || tar --no-same-owner -xf "$WORK/src/zlib-1.3.1.tar.gz" -C "$WORK"
[ -d "$WORK/bzip2-1.0.8" ] || tar --no-same-owner -xf "$WORK/src/bzip2-1.0.8.tar.gz" -C "$WORK"
SQ=$WORK/sqlite-amalgamation-3520000
[ -d "$SQ" ] || python3 -m zipfile -e "$WORK/src/sqlite-amalgamation-3520000.zip" "$WORK"
grep -q vos_sql_tick "$SQ/sqlite3.c" || patch -s -p1 -d "$SQ" < "$here/sqlite.diff"
O="-O2 -w -ffreestanding"
double() {  # name source flags: the C of tcc, where long double is double and clang has 128 bits
    "$CC" $O $3 -E -P "$2" -o "$VOS_LIBC/o/$1.0.i"
    python3 "$top/programs/tcc/prepare.py" c "$VOS_LIBC/o/$1.0.i" "$VOS_LIBC/o/$1.i"
    "$CC" $O -c "$VOS_LIBC/o/$1.i" -o "$VOS_LIBC/o/$1.o"
}
double wasm_libc "$PY_TCC/lib/wasm/wasm_libc.c" "-DHEAP_GROWS -DHEAP_SIZE=(${HEAP_MB:-256}UL*1024*1024)"
double port "$here/port/port.c" ""
"$CC" $O -c "$C/core.c" -o "$VOS_LIBC/o/core.o"
"$CC" $O -c "$C/vos.c" -o "$VOS_LIBC/o/vos.o"
"$CC" $O -c "$C/entry.c" -o "$VOS_LIBC/entry.o"
"$CC" $O -c -Dmain=vos_start "$here/port/start.c" -o "$VOS_LIBC/start.o"
"$CLANG" --target=wasm64 -c "$C/signal.s" -o "$VOS_LIBC/o/signal.o"
"$CLANG" --target=wasm64 -c "$top/programs/tcc/nap.s" -o "$VOS_LIBC/o/nap.o"
WEAK='-Dweak_alias(a,b)=extern __typeof(a) b __attribute__((__weak__,__alias__(#a)))'
for f in wcslen wcscpy wcsncpy wcscat wcschr wcsrchr wcstok wcsspn wcscspn wcscmp wcsncmp wmemcpy wmemset \
         wmemchr wmemcmp memrchr strnlen; do
    "$CC" $O -c -Dhidden= "$WEAK" -I"$here/musl" "$WORK/musl-1.2.6/src/string/$f.c" -o "$VOS_LIBC/o/s_$f.o"
done
for f in internal mbrtowc mbtowc mbsinit mbsrtowcs mbstowcs wcrtomb wcsrtombs wcstombs; do
    "$CC" $O -c -Dhidden= -I"$here/musl" "$WORK/musl-1.2.6/src/multibyte/$f.c" -o "$VOS_LIBC/o/w_$f.o"
done
# The whole of libm is musl's and not JavaScript's Math: every browser gives the same digits.
for f in acos acosh asin asinh atan atan2 atanh cbrt ceil copysign cos cosh erf exp exp2 expm1 fabs floor fma \
         fmod frexp hypot ldexp log log10 log1p log2 modf nextafter pow remainder remquo rint round scalbn sin \
         sinh tan tanh trunc __cos __expo2 __math_divzero __math_invalid __math_oflow __math_uflow __math_xflow \
         __rem_pio2 __rem_pio2_large __sin __tan exp_data log_data log2_data pow_data; do
    "$CC" $O -c -Dhidden= '-Dweak_alias(a,b)=' -I"$here/musl" -I"$WORK/musl-1.2.6/src/internal" \
        "$WORK/musl-1.2.6/src/math/$f.c" -o "$VOS_LIBC/o/m_$f.o"
done
for f in adler32 compress crc32 deflate infback inffast inflate inftrees trees uncompr zutil; do
    "$CC" -O2 -w -c -DHAVE_UNISTD_H "$WORK/zlib-1.3.1/$f.c" -o "$VOS_LIBC/zlib/$f.o"
done
for f in blocksort bzlib compress crctable decompress huffman randtable; do
    "$CC" -O2 -w -c "$WORK/bzip2-1.0.8/$f.c" -o "$VOS_LIBC/bz2/$f.o"
done
# No WAL: it wants memory that two processes share.  PRAGMA journal_mode=WAL answers "delete".
"$CC" -O2 -w -c -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_WAL -DHAVE_LOCALTIME_R=1 -DHAVE_USLEEP=1 \
    "$SQ/sqlite3.c" -o "$VOS_LIBC/sqlite3.o"
$AR rcs "$VOS_LIBC/libsqlite3.a" "$VOS_LIBC/sqlite3.o"
"$CC" -O2 -w -c "$here/ffi/ffi.c" -o "$VOS_LIBC/ffi.o"
$AR rcs "$VOS_LIBC/libffi.a" "$VOS_LIBC/ffi.o"
$AR rcs "$VOS_LIBC/libvos.a" "$VOS_LIBC"/o/*.o
$AR rcs "$VOS_LIBC/libz.a" "$VOS_LIBC"/zlib/*.o
$AR rcs "$VOS_LIBC/libbz2.a" "$VOS_LIBC"/bz2/*.o
echo 'typedef int it_is_in_libvos_a;' > "$VOS_LIBC/empty.c"
"$CC" -c "$VOS_LIBC/empty.c" -o "$VOS_LIBC/empty.o"
for f in m pthread; do $AR rcs "$VOS_LIBC/lib$f.a" "$VOS_LIBC/empty.o"; done

say "CPython: a native build, it freezes modules and compiles the library"
S=$WORK/cpython
CPYTHON_COMMIT=2dc476bcb9142cd25d7e1d52392b73a3dcdf1756      # v3.12.8
[ -d "$S" ] || git clone -q --depth 1 -b v3.12.8 https://github.com/python/cpython "$S" 2> /dev/null
[ "$(git -C "$S" rev-parse HEAD)" = $CPYTHON_COMMIT ] || { echo "$S is not v3.12.8"; exit 1; }
grep -q __VOS__ "$S/Include/cpython/pystate.h" || patch -s -p1 -d "$S" < "$here/cpython.diff"
N=$WORK/python-native
if [ ! -x "$N/python" ]; then
    mkdir -p "$N"
    (cd "$N" && "$S/configure" --prefix=/usr --disable-test-modules > configure.log 2>&1 &&
        make -j"$JOBS" python > make.log 2>&1) || { tail -n 5 "$N"/*.log; exit 1; }
fi

say "CPython: configure and compile with clang"
B=$WORK/python-wasm
D="-Dthread_local= -DHAVE_PTHREAD_STUBS=1 -D_Py_FORCE_UTF8_LOCALE -DVOS_PERIOD=${VOS_PERIOD:-200000}"
rm -rf "$B"; mkdir -p "$B"
export MODULE_BUILDTYPE=static
(cd "$B" && CONFIG_SITE=$here/config.site CC=$CC AR=$AR RANLIB=true READELF=true PKG_CONFIG=false CPPFLAGS=$D OPT="-DNDEBUG -O2 -w" \
    ZLIB_CFLAGS="-I$WORK/zlib-1.3.1" ZLIB_LIBS=-lz \
    BZIP2_CFLAGS="-I$WORK/bzip2-1.0.8" BZIP2_LIBS=-lbz2 \
    LIBSQLITE3_CFLAGS="-I$SQ" LIBSQLITE3_LIBS=-lsqlite3 \
    LIBFFI_CFLAGS="-I$here/ffi" LIBFFI_LIBS=-lffi \
    "$S/configure" --host=wasm32-unknown-linux --build=x86_64-pc-linux-gnu --with-build-python="$N/python" \
    --prefix=/usr --disable-ipv6 --disable-shared --without-ensurepip --without-computed-gotos \
    --disable-test-modules > configure.log 2>&1) || { tail -n 5 "$B/configure.log"; exit 1; }
MODLIBS="Modules/_decimal/libmpdec/libmpdec.a Modules/expat/libexpat.a Modules/_hacl/libHacl_Hash_SHA2.a"
(cd "$B" && make -j"$JOBS" libpython3.12.a $MODLIBS > make.log 2>&1) || { grep error: "$B/make.log"; exit 1; }
(cd "$B" && "$CC" -O2 -c $D -IInclude -I. -I"$S/Include" -Dmain=vos_main "$S/Programs/python.c" -o python_main.o)

say "wasm; wasm-opt takes a few minutes"
EXPORT=
for f in malloc __cs_suspend vos_signal wasmgen_heap_base wasmgen_heap_size wasmgen_heap_mask wasmgen_heap_mask_len __heap_base; do
    EXPORT="$EXPORT -Wl,--export=$f"
done
(cd "$B" && "$CLANG" --target=wasm64 -nostdlib -Wl,--no-entry -Wl,--stack-first -Wl,-z,stack-size=8388608 -Wl,--strip-debug \
    -Wl,--initial-memory=$((${START_MB:-32} * 1048576)) \
    $EXPORT "$VOS_LIBC"/entry.o "$VOS_LIBC"/start.o python_main.o \
    libpython3.12.a $MODLIBS "$VOS_LIBC/libffi.a" "$VOS_LIBC/libsqlite3.a" "$VOS_LIBC/libbz2.a" "$VOS_LIBC/libz.a" "$VOS_LIBC/libvos.a" -o python64.wasm)
# -g keeps the names of functions for link.py
"${WASM_OPT:-wasm-opt}" "$B/python64.wasm" -g --enable-memory64 --enable-bulk-memory --enable-mutable-globals --enable-sign-ext \
    --enable-nontrapping-float-to-int --memory64-lowering --asyncify --pass-arg=asyncify-ignore-imports -O2 \
    --strip-producers --strip-target-features -o "$B/python32.wasm"
python3 "$C/link.py" "$B/python32.wasm" "$B/python.wasm"

say "the library"
touch "$B/python"           # sysconfig wants a project folder
(cd "$B" && _PYTHON_PROJECT_BASE=$B _PYTHON_HOST_PLATFORM=linux-wasm32 PYTHONPATH=$S/Lib \
    _PYTHON_SYSCONFIGDATA_NAME=_sysconfigdata__linux_ "$N/python" -S -m sysconfig --generate-posix-vars)
rm -rf "$WORK/python-root"
PYTHONPATH=$S/Lib "$N/python" -S "$here/pack_lib.py" "$S/Lib" "$here/lib" "$B"/build/lib.*/_sysconfigdata__linux_.py \
    "$WORK/python-root/usr/lib/python3.12"
python3 "$here/pack_vwpk.py" "${VERSION:-3.12.8-2}" "$B/python.wasm" "$WORK/python-root" "$WORK/python3.vwpk"
ls -l "$WORK/python3.vwpk"
sha256sum "$WORK/python3.vwpk"
