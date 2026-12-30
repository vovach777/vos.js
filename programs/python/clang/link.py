"""link.py IN.wasm OUT.wasm : the section `wasmgen` for core/wasmcore.js: the entry, the handler of signals (vos.c),
the heap: with it fork copies only the pages that are in use"""
import json, os, sys
args, sys.argv = sys.argv[1:], ['prepare.py', 'c', os.devnull, os.devnull]
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../tcc'))
sys.dont_write_bytecode = True
import prepare
b = open(args[0], 'rb').read()
m = prepare.meta(b)
m['data_end'] = m['memory_pages'] * 65536          # there is data behind the heap too
m['functions'] = {'start': {'params': ['i64', 'u64', 'u64'], 'result': 'i64', 'vararg': False},
                  'vos_signal': {'params': ['i64'], 'result': 'void', 'vararg': False, 'addr': 4096}}
body = b'\x07wasmgen' + json.dumps(m, sort_keys=True).encode()
open(args[1], 'wb').write(b + b'\0' + prepare.uleb(len(body)) + body)
