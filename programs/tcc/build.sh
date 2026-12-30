#!/bin/sh
# tcc into wasm by clang:  build.sh TINYCC OUT.wasm WORK
# TINYCC: a configured checkout of vovach777/tinycc, branch wasm.  WORK: a folder for objects.
# CLANG=clang: 18, with its wasm-ld.  WASM_OPT: wasm-opt of binaryen (134 was used).
set -eu
here=$(cd "$(dirname "$0")" && pwd); T=$1; out=$2; W=$3; CLANG=${CLANG:-clang}
mkdir -p "$W"
flags="--target=wasm64 -std=gnu11 -O2 -w -ffreestanding -mbulk-memory -mllvm -wasm-enable-sjlj -mexception-handling \
    -nostdinc -isystem $($CLANG -print-resource-dir)/include -isystem $T/lib/py/libpy/include"
c() {   # name source flags...
    n=$1; s=$2; shift 2
    $CLANG $flags "$@" -E -P "$s" -o "$W/$n.0.i"
    python3 "$here/prepare.py" c "$W/$n.0.i" "$W/$n.i"
    $CLANG $flags -c "$W/$n.i" -o "$W/$n.o"
}
c tcc "$T/tcc.c" -I"$T" -DTCC_TARGET_PY '-DCONFIG_TCCDIR="/usr/lib/tcc"' -DCONFIG_TCC_STATIC -DCONFIG_TCC_SEMLOCK=0 \
    -DCONFIG_TCC_BACKTRACE=0
c libc "$T/lib/wasm/wasm_libc.c"
c shim "$here/shim.c"
$CLANG --target=wasm64 -mexception-handling -c "$here/exit.s" -o "$W/exit.o"
$CLANG --target=wasm64 -c "$here/nap.s" -o "$W/nap.o"
# the core puts strings into the memory of the program with its malloc
$CLANG --target=wasm64 -nostdlib -Wl,--no-entry -Wl,--stack-first -Wl,-z,stack-size=8388608 -Wl,--strip-debug \
    -Wl,--export=malloc -Wl,--export=__cs_suspend "$W/tcc.o" "$W/libc.o" "$W/shim.o" "$W/exit.o" "$W/nap.o" -o "$W/tcc64.wasm"
${WASM_OPT:-wasm-opt} "$W/tcc64.wasm" --enable-memory64 --enable-exception-handling --enable-bulk-memory --enable-mutable-globals \
    --enable-sign-ext --memory64-lowering --asyncify --pass-arg=asyncify-ignore-imports -O2 --strip-producers --strip-target-features -o "$W/tcc32.wasm"
python3 "$here/prepare.py" meta "$W/tcc32.wasm" "$out"
