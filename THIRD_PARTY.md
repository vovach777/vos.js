# Чужие программы

| Где | Что | Лицензия | Исходники |
|---|---|---|---|
| `bin/busybox.wasm` | BusyBox 1.36.1 с правками | GPL-2.0 | https://busybox.net/downloads/busybox-1.36.1.tar.bz2; правки, настройка и порт: `programs/busybox`; сборка: `tools/build.sh` |
| `bin/busybox.wasm` | из musl 1.2.6: регулярные выражения и `glob` | MIT | https://musl.libc.org/releases/musl-1.2.6.tar.gz; правки: `programs/busybox/musl.diff` |
| `bin/busybox.wasm` | библиотека C из tinycc, `lib/wasm/wasm_libc.c` | лицензия репозитория tinycc, LGPL-2.1 | https://github.com/vovach777/tinycc, коммит 6488718f, и `programs/wasmmat-yield-malloc.patch` |
| `bin/tcc.wasm`, `bin/tcc-lib.tar.gz` | tinycc, его заголовки и библиотека C | LGPL-2.1 | там же; сборка `tcc.wasm`: `programs/tcc` |
| `bin/wasmmat.wasm`, `test/wasmmat.elf.gz`, `src/wasmmat.js` | перенос `tools/wasmmat.py` из tinycc на C и на JavaScript | LGPL-2.1 | `programs/wasmmat`, `src/wasmmat.js`; оригинал там же |
| `python3.vwpk` в `vos-packages` | CPython 3.12.8 и его библиотека на Python, с expat, libmpdec и HACL* внутри | PSF, `licenses/cpython-PSF.txt`; у вложенных свои, в их исходниках | https://github.com/python/cpython, тег v3.12.8; правки, настройка и порт: `programs/python`; сборка: `tools/build_python.sh` |
| `python3.vwpk` в `vos-packages` | из musl 1.2.6: математика и строки `wchar_t`; zlib 1.3.1; библиотека C из tinycc | MIT; zlib; LGPL-2.1 | адреса и суммы в `tools/build_python.sh`, `programs/wasm-libc-stdio.patch`, `programs/wasm-libc-heap.patch`, `programs/wasm-libc-bins.patch` |
| `python3.vwpk` в `vos-packages` | bzip2 1.0.8 | своя, вроде BSD, `licenses/bzip2.txt` | https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz |
| `python3.vwpk` в `vos-packages` | SQLite 3.52.0 | общественное достояние | https://sqlite.org/2026/sqlite-amalgamation-3520000.zip; правка `programs/python/sqlite.diff` |
| `core/` | ядро: `tools/wasmcore.js`, `wasmproc.js`, `wasmterm.js` из tinycc | лицензия репозитория tinycc, LGPL-2.1 | там же, и `programs/wasmcore-exec.patch` |
| `vendor/xterm/` | `@xterm/xterm` 6.0.0 и `@xterm/addon-fit` 0.11.0 | MIT, `vendor/xterm/LICENSE`, `LICENSE.addon-fit` | https://github.com/xtermjs/xterm.js |

Суммы SHA-256 архивов BusyBox и musl записаны в `tools/build.sh`. Тексты лицензий: папка `licenses`; для `python3` ещё и `licenses/python3` в `vos-packages`.
