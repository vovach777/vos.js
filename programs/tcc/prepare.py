"""prepare.py meta IN.wasm OUT.wasm : adds the section `wasmgen` that core/wasmcore.js reads;
    `copy_stack` there says that the program can sleep and fork
prepare.py c IN.i OUT.i : preprocessed C with double for long double, as the C of pygen has it (clang has 128 bits)"""
import json, re, sys

def uleb(n):
    out = bytearray()
    while n > 127: out.append(n & 127 | 128); n >>= 7
    return bytes(out + bytes([n]))

def meta(b):
    def u():
        nonlocal at
        r = s = 0
        while True:
            c = b[at]; at += 1; r |= (c & 127) << s; s += 7
            if c < 128: return r
    def name():
        nonlocal at
        n = u(); at += n
        return b[at - n:at].decode()
    at, types, imports, pages = 8, [], [], 0
    while at < len(b):
        kind = b[at]; at += 1; size = u(); end = at + size
        if kind == 1:
            for _ in range(u()):
                assert b[at] == 0x60; at += 1
                n = u(); at += n
                n = u(); types.append(b[at:at + n]); at += n
        elif kind == 2:
            for _ in range(u()):
                module, field = name(), name()
                assert module == 'env' and b[at] == 0, field; at += 1
                imports.append({'cfunc': field, 'name': field, 'params': [],
                                'result': {b'': 'void', b'\x7e': 'i64', b'\x7c': 'f64', b'\x7d': 'f32'}[types[u()]]})
        elif kind == 5:
            assert u() == 1 and b[at] in (0, 1), 'one memory with 32-bit addresses'; at += 1
            pages = u()
        at = end
    return {'format': 1, 'generator': 'clang', 'entry': 'start', 'memory_pages': pages, 'copy_stack': {'base': 0}, 'imports': imports,
            'functions': {'start': {'params': ['i64', 'u64'], 'result': 'i64', 'vararg': False}}}

mode, source, target = sys.argv[1:]
if mode == 'c':
    s = open(source).read()
    s = re.sub(r'"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|\blong\s+double\b|\b(\d+\.\d*(?:[eE][+-]?\d+)?)[lL]\b',
               lambda m: m[1] or ('double' if m[0][0] == 'l' else m[0]), s)
    open(target, 'w').write(s)
else:
    b = open(source, 'rb').read()
    body = b'\x07wasmgen' + json.dumps(meta(b), sort_keys=True).encode()
    open(target, 'wb').write(b + b'\0' + uleb(len(body)) + body)
