"""Packs python3 as a package of vos-packages: pack_vwpk.py VERSION python.wasm ROOT OUT.vwpk

A zip with package.json, code/python3.wasm and files/, which is ROOT: the tree laid over the root of
the machine.  The same input gives the same bytes.
"""
import json
import os
import sys
import zipfile


def main(version, wasm, root, out):
    info = {"format": "vos-wasm-package", "name": "python3", "version": version,
            "about": "CPython " + version.split("-")[0] + " with its library, compiled by clang",
            "programs": {"python3": "code/python3.wasm"}, "links": {"/bin/python": "/bin/python3"}}
    names = sorted(os.path.relpath(os.path.join(at, f), root).replace(os.sep, "/")
                   for at, _, files in os.walk(root) for f in files)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        def add(name, data):
            zi = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            zi.external_attr = 0o644 << 16
            zi.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(zi, data)
        add("package.json", json.dumps(info, indent=1) + "\n")
        with open(wasm, "rb") as f:
            add("code/python3.wasm", f.read())
        for name in names:
            with open(os.path.join(root, name), "rb") as f:
                add("files/" + name, f.read())


if __name__ == "__main__":
    main(*sys.argv[1:])
