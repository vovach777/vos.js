"""Lays out the standard library for vos.js: pack_lib.py Lib OWN _sysconfigdata.py OUT

OWN is programs/python/lib: modules that take the place of those that need a network, threads or a library.

Sources with .pyc beside them, as an installed Python has.  The .pyc are of the unchecked-hash
kind, so the machine neither compiles them nor looks at the time of the source.  Runs in the
native python of the same version, which has no modules in C but its own.
"""
import importlib._bootstrap_external as ext
import _imp
import os
import sys

# Tests, windows on a screen, installers, and what cannot work without a missing module.
SKIP_DIRS = {"__pycache__", "test", "tests", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3", "venv",
             "dbm", "curses", "msilib", "distutils"}
SKIP_FILES = {"turtle.py", "antigravity.py", "msvcrt.py", "_aix_support.py", "_osx_support.py",
              "_ios_support.py", "nturl2path.py"}


def files(lib):
    for at, dirs, names in os.walk(lib):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.endswith((".dist-info", "-packages"))]
        for n in names:
            if n.endswith(".py") and not (at == lib and n in SKIP_FILES):
                yield os.path.relpath(os.path.join(at, n), lib)


def add(out, name, data):
    if len("usr/lib/python3.12/" + name) > 100:
        sys.exit(f"{name}: the reader of tar in worker.js takes names of 100 characters at most")
    path = os.path.join(out, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def add_module(out, name, path):
    with open(path, "rb") as f:
        source = f.read()
    code = compile(source, "/usr/lib/python3.12/" + name, "exec", dont_inherit=True, optimize=0)
    pyc = ext._code_to_hash_pyc(code, _imp.source_hash(ext._RAW_MAGIC_NUMBER, source), False)
    head, tail = os.path.split(name)
    add(out, name, source)
    add(out, os.path.join(head, "__pycache__", tail[:-3] + ".cpython-312.pyc"), pyc)


def main(lib, own, sysconfigdata, out):
    for name in files(lib):
        add_module(out, name, os.path.join(lib, name))
    for name in files(own):
        add_module(out, name, os.path.join(own, name))
    add_module(out, os.path.basename(sysconfigdata), sysconfigdata)
    add(out, "lib-dynload/README", b"All modules in C are inside python3.\n")


main(*sys.argv[1:])
