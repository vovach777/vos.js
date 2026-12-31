"""link.py IN.wasm OUT.wasm : the section `wasmgen` for core/wasmcore.js: the entry, the handler of signals (vos.c),
the heap: with it fork copies only the pages that are in use.

Two functions are made longer, see HEAVY.

For the core the memory ends where the data of the linker ends: its own arena begins there, in the gap that wasm_libc.c
leaves below the heap.  The heap grows with the memory."""
import json, os, sys
args, sys.argv = sys.argv[1:], ['prepare.py', 'c', os.devnull, os.devnull]
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../tcc'))
sys.dont_write_bytecode = True
import prepare


# WebKit compiles a hot function once more with its optimizing compiler, unless the function has more than 100000 bytes
# (JSC, maximumOMGCandidateCost).  For these two that takes 300 to 500 MB of memory for a second or two, more than a page
# has on a phone, and SQLite does not become faster by it.  Code that never runs puts them over the limit.
HEAVY = 'sqlite3VdbeExec', 'finalize_interp_clear'
LIMIT = 100001


class Reader:
    def __init__(self, b, at=0): self.b, self.at = b, at

    def u(self):
        r = s = 0
        while True:
            c = self.b[self.at]; self.at += 1; r |= (c & 127) << s; s += 7
            if c < 128: return r

    def take(self, n): self.at += n; return self.b[self.at - n:self.at]
    def bytes(self): return self.take(self.u())


def section(kind, body): return bytes([kind]) + prepare.uleb(len(body)) + body


def longer(body):
    if len(body) >= LIMIT: return body
    r = Reader(body)
    for _ in range(r.u()): r.u(); r.at += 1         # the locals
    return body[:r.at] + b'\x02\x40\x0c\x00' + b'\x01' * (LIMIT - len(body)) + b'\x0b' + body[r.at:]      # block; br 0; nop...; end


def finish(b):              # the module without its names and with HEAVY made longer, the value of __heap_base
    r, parts, names, imported, values, base = Reader(b, 8), [], {}, 0, [], None
    while r.at < len(b):
        kind = r.take(1)[0]; body = r.bytes(); q = Reader(body)
        if kind == 0 and q.bytes() == b'name':
            while q.at < len(body):
                part = q.take(1)[0]; f = Reader(q.bytes())
                if part == 1:
                    for _ in range(f.u()): number = f.u(); names[f.bytes().decode()] = number
            continue
        if kind == 2:
            for _ in range(q.u()): q.bytes(); q.bytes(); assert q.take(1) == b'\0'; q.u(); imported += 1
        elif kind == 6:
            for _ in range(q.u()):
                assert q.take(3)[2] in (0x41, 0x42), 'a global that is not an integer constant'
                values.append(q.u()); assert q.take(1) == b'\x0b'
        elif kind == 7:
            for _ in range(q.u()):
                name, what, number = q.bytes(), q.take(1)[0], q.u()
                if name == b'__heap_base': assert what == 3; base = values[number]
        parts.append((kind, body))
    heavy = {names[name] - imported for name in HEAVY}
    out = [b[:8]]
    for kind, body in parts:
        if kind == 10:
            q = Reader(body); n = q.u(); code = [prepare.uleb(n)]
            for i in range(n):
                f = q.bytes()
                if i in heavy: f = longer(f)
                code += [prepare.uleb(len(f)), f]
            body = b''.join(code)
        out.append(section(kind, body))
    return b''.join(out), base


b, base = finish(open(args[0], 'rb').read())
m = prepare.meta(b)
m['memory_pages'] = (base + 65535) // 65536
m['data_end'] = m['memory_pages'] * 65536
m['functions'] = {'start': {'params': ['i64', 'u64', 'u64'], 'result': 'i64', 'vararg': False},
                  'vos_signal': {'params': ['i64'], 'result': 'void', 'vararg': False, 'addr': 4096}}
body = b'\x07wasmgen' + json.dumps(m, sort_keys=True).encode()
open(args[1], 'wb').write(b + b'\0' + prepare.uleb(len(body)) + body)
