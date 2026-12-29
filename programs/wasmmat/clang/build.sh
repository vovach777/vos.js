#!/bin/sh
# wasmmat.c into wasm by clang:  build.sh OUT.wasm [more flags of clang]
# CLANG=clang: 18 was used, with its wasm-ld.  For the stack 1 MB, below the data: an overflow is a trap.
set -eu
here=$(cd "$(dirname "$0")" && pwd); out=$1; shift; CLANG=${CLANG:-clang}
$CLANG --target=wasm32 -std=gnu11 -O2 -Wall -Wextra -ffreestanding -nostdlib -mbulk-memory -mnontrapping-fptoint \
    -nostdinc -isystem "$here/include" -isystem "$($CLANG -print-resource-dir)/include" "$@" \
    -Wl,--no-entry -Wl,--stack-first -Wl,-z,stack-size=1048576 -Wl,--strip-all \
    "$here/../wasmmat.c" "$here/libc.c" -o "$out"
