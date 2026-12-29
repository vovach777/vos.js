// The twin of tools/wasmmat.py from vovach777/tinycc (branch wasm) in plain
// JavaScript: an ELF of py-tcc (EM_PYGEN, the IR of py-gen.c as text) becomes a
// WebAssembly module.  The same ELF with the same options gives the same bytes
// as the Python one, the `wasmgen` section included; test/wasmmat.sh compares.
//
//   WasmMat.materialize(elfBytes, { stackSize, copyStack, yieldLoops }) -> { wasm, meta }
//
// Names of functions and fields are those of wasmmat.py, so that a change there
// is easy to repeat here.  What the code means: docs/WASMGEN.md in tinycc.
// Numbers: a value of the IR is a Number while it is exact and a BigInt beyond.
(function (root) {
'use strict';

class WasmMatError extends Error {}

// ---------------------------------------------------------------- wasm encoding

const I32 = 0x7F, I64 = 0x7E, F32 = 0x7D, F64 = 0x7C, VOID = 0x40, FUNCREF = 0x70, UNREACHABLE = 0x00,
  BLOCK = 0x02, LOOP = 0x03, IF = 0x04, ELSE = 0x05, END = 0x0B, BR = 0x0C, BR_IF = 0x0D, BR_TABLE = 0x0E,
  RETURN = 0x0F, CALL = 0x10, DROP = 0x1A, LOCAL_GET = 0x20, LOCAL_SET = 0x21, GLOBAL_GET = 0x23,
  GLOBAL_SET = 0x24, I64_LOAD = 0x29, F32_LOAD = 0x2A, F64_LOAD = 0x2B, I64_LOAD8_S = 0x30, I64_LOAD8_U = 0x31,
  I64_LOAD16_S = 0x32, I64_LOAD16_U = 0x33, I64_LOAD32_S = 0x34, I64_LOAD32_U = 0x35, I64_STORE = 0x37,
  F32_STORE = 0x38, F64_STORE = 0x39, I64_STORE8 = 0x3C, I64_STORE16 = 0x3D, I64_STORE32 = 0x3E,
  I32_CONST = 0x41, I64_CONST = 0x42, F64_CONST = 0x44, I64_EQZ = 0x50, I64_EQ = 0x51, I64_NE = 0x52,
  I64_LT_S = 0x53, I64_LT_U = 0x54, I64_GT_S = 0x55, I64_GT_U = 0x56, I64_LE_S = 0x57, I64_LE_U = 0x58,
  I64_GE_S = 0x59, I64_GE_U = 0x5A, F32_EQ = 0x5B, F32_NE = 0x5C, F32_LT = 0x5D, F32_GT = 0x5E, F32_LE = 0x5F,
  F32_GE = 0x60, F64_EQ = 0x61, F64_NE = 0x62, F64_LT = 0x63, F64_GT = 0x64, F64_LE = 0x65, F64_GE = 0x66,
  I32_EQZ = 0x45, I32_AND = 0x71, I64_ADD = 0x7C, I64_SUB = 0x7D, I64_MUL = 0x7E, I64_DIV_S = 0x7F,
  I64_DIV_U = 0x80, I64_REM_S = 0x81, I64_REM_U = 0x82, I64_AND = 0x83, I64_OR = 0x84, I64_XOR = 0x85,
  I64_SHL = 0x86, I64_SHR_S = 0x87, I64_SHR_U = 0x88, F32_ADD = 0x92, F32_SUB = 0x93, F32_MUL = 0x94,
  F32_DIV = 0x95, F64_NEG = 0x9A, F64_ADD = 0xA0, F64_SUB = 0xA1, F64_MUL = 0xA2, F64_DIV = 0xA3,
  I32_WRAP_I64 = 0xA7, I64_EXTEND_I32_U = 0xAD, I64_TRUNC_F64_S = 0xB0, I64_TRUNC_F64_U = 0xB1,
  F32_CONVERT_I64_S = 0xB4, F32_CONVERT_I64_U = 0xB5, F32_DEMOTE_F64 = 0xB6, F64_CONVERT_I64_S = 0xB9,
  F64_CONVERT_I64_U = 0xBA, F64_PROMOTE_F32 = 0xBB, I64_REINTERPRET_F64 = 0xBD, F64_REINTERPRET_I64 = 0xBF,
  I64_EXTEND8_S = 0xC2, I64_EXTEND16_S = 0xC3, I64_EXTEND32_S = 0xC4, FC_TRUNC_SAT_F64_S = [0xFC, 0x02],
  FC_TRUNC_SAT_F64_U = [0xFC, 0x03], FC_MEMORY_COPY = [0xFC, 0x0A, 0x00, 0x00];

// globals
const G_SP = 0;
const G_SL = 1;
const G_LJ = 2;             // pending longjmp: address of the jmp_buf, or 0
const G_LJV = 3;            // the value passed to longjmp
const G_VLA_SEQ = 4;        // monotonically increasing VLA record id
// --copy-stack: the address of the next shadow frame, the resume cursor, the
// saved top and the pending-unwind flag
const G_CS_TOP = 5;
const G_CS_CUR = 6;
const G_CS_SAVED_TOP = 7;
const G_CS_SUSP = 8;
// --yield-loops N: loop back edges left before the host is asked to yield
const G_LOOP_BUDGET = 9;

const EM_PYGEN = 0x5059;
const SHF_ALLOC = 0x2;
const SHF_EXECINSTR = 0x4;

const INT_TYPES = {
  __proto__: null,
  i8: [8, true], u8: [8, false], i16: [16, true], u16: [16, false],
  i32: [32, true], u32: [32, false], i64: [64, true], u64: [64, false]
};
const FLOAT_TYPES = ['f32', 'f64'];
const SETJMP_NAMES = ['setjmp', '_setjmp', 'sigsetjmp', '__sigsetjmp'];
const LONGJMP_NAMES = ['longjmp', '_longjmp', 'siglongjmp', '__siglongjmp'];
const MARKERS = ['.switch', '.swdisp', '.endswitch', '.goto', '.noreturn'];
const CMP_OPS = ['eq', 'ne', 'lt', 'le', 'gt', 'ge'];

const STACK_SIZE = 1 << 20;       // 1 MiB of frames
const CS_SIZE = 1 << 20;          // --copy-stack: shadow frames above the C stack
const STACK_RESERVE = 1 << 16;    // kept for malloc/free below a large frame
// The allocator and its helpers are the fallback itself: their frames must
// never be moved to the heap, or a nearly full stack makes malloc_impl call
// malloc for its own frame forever.
const ALLOC_INTERNAL_FUNCS = ['malloc', 'malloc_impl', 'free', 'heap_init', 'free_insert', 'free_remove',
  'trim_tail', 'heap_mark', 'heap_check_ptr'];
const FRAME_LIMIT = 256;
const PAGE = 65536;

const LOADS = {
  i8: I64_LOAD8_S, u8: I64_LOAD8_U, i16: I64_LOAD16_S, u16: I64_LOAD16_U,
  i32: I64_LOAD32_S, u32: I64_LOAD32_U, i64: I64_LOAD, u64: I64_LOAD
};
const STORES = { 8: I64_STORE8, 16: I64_STORE16, 32: I64_STORE32, 64: I64_STORE };
const CMP_I64 = {
  eq: I64_EQ, ne: I64_NE, lt: I64_LT_S, gt: I64_GT_S, le: I64_LE_S, ge: I64_GE_S,
  ult: I64_LT_U, ugt: I64_GT_U, ule: I64_LE_U, uge: I64_GE_U
};
const CMP_F32 = { eq: F32_EQ, ne: F32_NE, lt: F32_LT, le: F32_LE, gt: F32_GT, ge: F32_GE };
const CMP_F64 = { eq: F64_EQ, ne: F64_NE, lt: F64_LT, le: F64_LE, gt: F64_GT, ge: F64_GE };

// The names that Python has already: wasmmat.py takes them from the Python that
// runs it (dir(builtins) and keyword.kwlist of 3.13), and a C function with such
// a name is exported as <name>__<address>.
const NAMES_BAD = new Set((`ArithmeticError AssertionError AttributeError BaseException BaseExceptionGroup BlockingIOError
  BrokenPipeError BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError
  ConnectionRefusedError ConnectionResetError DeprecationWarning EOFError Ellipsis EncodingWarning
  EnvironmentError Exception ExceptionGroup False FileExistsError FileNotFoundError FloatingPointError
  FutureWarning GeneratorExit IOError ImportError ImportWarning IndentationError IndexError InterruptedError
  IsADirectoryError KeyError KeyboardInterrupt LookupError M MemoryError ModuleNotFoundError NameError None
  NotADirectoryError NotImplemented NotImplementedError OSError OverflowError PendingDeprecationWarning
  PermissionError ProcessLookupError PythonFinalizationError RecursionError ReferenceError ResourceWarning
  RuntimeError RuntimeWarning StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError
  SystemExit TabError TimeoutError True TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError
  UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning ZeroDivisionError abs aiter
  all and anext any as ascii assert async await bin bool break breakpoint bytearray bytes callable chr class
  classmethod compile complex continue copyright credits def del delattr dict dir divmod elif else enumerate
  eval except exec exit filter finally float for format from frozenset getattr global globals hasattr hash
  help hex id if import in input int is isinstance issubclass iter lambda len license list locals map max
  memoryview min next nonlocal not object oct open or ord pass pow print property quit raise range repr return
  reversed round set setattr slice sorted staticmethod str sum super sys try tuple type vars while with yield
  zip`).split(/\s+/));

// ---- numbers as Python reads them
function num(s) {
  if (!/^[+-]?\d+$/.test(s)) throw new WasmMatError(`bad number ${repr(s)}`);
  if (s.length < 16) return Number(s) + 0;             // + 0: no negative zero
  const v = BigInt(s[0] === '+' ? s.slice(1) : s), n = Number(v);
  return Number.isSafeInteger(n) ? n : v;
}

function hex(s) {
  const n = Number('0x' + s);
  if (Number.isNaN(n)) throw new WasmMatError(`bad hexadecimal number ${repr(s)}`);
  return Number.isSafeInteger(n) ? n : BigInt('0x' + s);
}

const repr = (s) => "'" + s + "'";
const align16 = (n) => Math.floor((n + 15) / 16) * 16;
const log2 = (n) => ({ 1: 0, 2: 1, 4: 2, 8: 3 })[n];
const sortedKeys = (map) => [...map.keys()].sort((a, b) => a - b);

// a.strip("[]")
function unbracket(s) {
  let a = 0, b = s.length;
  while (a < b && (s[a] === '[' || s[a] === ']')) a++;
  while (b > a && (s[b - 1] === '[' || s[b - 1] === ']')) b--;
  return a || b < s.length ? s.slice(a, b) : s;
}

function norm_const(v, ty) {
  const [bits, signed] = INT_TYPES[ty];
  if (bits === 64) return v;                           // i64c keeps the low 64 bits
  const m = 2 ** bits;
  v = typeof v === 'bigint' ? Number(BigInt.asUintN(bits, v)) : ((v % m) + m) % m;
  return signed && v >= m / 2 ? v - m : v;
}

// The bits of a double constant as [low, high]: a NaN does not keep its bits as
// a Number.
const f64view = new DataView(new ArrayBuffer(8));
function float_const_value(hexbits) {
  if (!/^[0-9a-fA-F]{1,16}$/.test(hexbits)) throw new WasmMatError(`bad float constant ${repr(hexbits)}`);
  if (hexbits.length !== 8) {
    const h = hexbits.padStart(16, '0');
    return [parseInt(h.slice(8), 16), parseInt(h.slice(0, 8), 16)];
  }
  const b = parseInt(hexbits, 16), frac = b & 0x7FFFFF;
  if (((b >>> 23) & 0xFF) === 0xFF && frac)            // NaN: quiet, as the processor converts it
    return [(frac << 29) >>> 0, ((b & 0x80000000) | 0x7FF80000 | (frac >>> 3)) >>> 0];
  f64view.setUint32(0, b);
  f64view.setFloat64(0, f64view.getFloat32(0));
  return [f64view.getUint32(4), f64view.getUint32(0)];
}

// Bytes of wasm with the encoders they need; also the body of a function.
class Code {
  constructor(cap) { this.b = new Uint8Array(cap || 256); this.n = 0; }
  room(k) {
    if (this.n + k <= this.b.length) return;
    const b = new Uint8Array(Math.max(this.b.length * 2, this.n + k));
    b.set(this.b.subarray(0, this.n));
    this.b = b;
  }
  bytes() { return this.b.subarray(0, this.n); }
  raw(bytes) { this.room(bytes.length); this.b.set(bytes, this.n); this.n += bytes.length; }
  op(a, b, c, d) {
    this.room(4);
    this.b[this.n++] = a;
    if (b === undefined) return;
    this.b[this.n++] = b;
    if (c === undefined) return;
    this.b[this.n++] = c;
    if (d !== undefined) this.b[this.n++] = d;
  }
  u(n) {
    if (!(n >= 0)) throw new WasmMatError(`internal: ${n} is not an unsigned number`);
    this.room(10);
    while (n > 0x7FFFFFFF) { this.b[this.n++] = (n % 128) | 0x80; n = Math.floor(n / 128); }
    while (n > 0x7F) { this.b[this.n++] = (n & 0x7F) | 0x80; n >>>= 7; }
    this.b[this.n++] = n;
  }
  s(n) {
    this.room(10);
    if (typeof n === 'bigint') {
      while (n < -0x40000000n || n > 0x3FFFFFFFn) { this.b[this.n++] = Number(n & 0x7Fn) | 0x80; n >>= 7n; }
      n = Number(n);
    }
    while (n < -0x40000000 || n > 0x3FFFFFFF) {
      this.b[this.n++] = (((n % 128) + 128) % 128) | 0x80;
      n = Math.floor(n / 128);
    }
    for (;;) {
      const b = n & 0x7F;
      n >>= 7;
      if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { this.b[this.n++] = b; return; }
      this.b[this.n++] = b | 0x80;
    }
  }
  i32c(v) { this.op(I32_CONST); this.s(typeof v === 'bigint' ? Number(BigInt.asIntN(32, v)) : v | 0); }
  i64c(v) { this.op(I64_CONST); this.s(typeof v === 'bigint' ? BigInt.asIntN(64, v) : v); }
  f64c(x) {                                            // a Number or the bits [low, high]
    if (typeof x !== 'object') {
      f64view.setFloat64(0, Number(x));
      x = [f64view.getUint32(4), f64view.getUint32(0)];
    }
    this.op(F64_CONST);
    for (const w of x) this.op(w & 0xFF, (w >>> 8) & 0xFF, (w >>> 16) & 0xFF, w >>> 24);
  }
  get(i) { this.op(LOCAL_GET); this.u(i); }
  set(i) { this.op(LOCAL_SET); this.u(i); }
  gget(i) { this.op(GLOBAL_GET); this.u(i); }
  gset(i) { this.op(GLOBAL_SET); this.u(i); }
  mem(op, align, offset) { this.op(op); this.u(align); this.u(offset); }
  str(s) { const b = new TextEncoder().encode(s); this.u(b.length); this.raw(b); }
}

// ---------------------------------------------------------------- the ELF and its IR

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function read_elf(data) {
  if (data.length < 64 || data[0] !== 0x7F || data[1] !== 0x45 || data[2] !== 0x4C || data[3] !== 0x46
      || data[4] !== 2 || data[5] !== 1) throw new WasmMatError('not a little-endian ELF64 file');
  const v = new DataView(data.buffer, data.byteOffset, data.length);
  const u64 = (at) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 0x100000000;
  const machine = v.getUint16(18, true);
  if (machine !== EM_PYGEN)
    throw new WasmMatError(`e_machine 0x${machine.toString(16)} is not pygen (0x${EM_PYGEN.toString(16)})`);
  const entry = u64(24), shoff = u64(40);
  const shentsize = v.getUint16(58, true), shnum = v.getUint16(60, true), shstrndx = v.getUint16(62, true);
  const sections = [];
  for (let i = 0; i < shnum; i++) {
    const p = shoff + i * shentsize;
    sections.push({ name: v.getUint32(p, true), type: v.getUint32(p + 4, true), flags: v.getUint32(p + 8, true),
      addr: u64(p + 16), off: u64(p + 24), size: u64(p + 32) });
  }
  const strtab = sections[shstrndx];
  for (const s of sections) {
    const at = strtab.off + s.name;
    s.name = utf8.decode(data.subarray(at, data.indexOf(0, at)));
  }
  return { entry, sections };
}

// str.strip() and str.split() of Python: other white space than that of JavaScript
const PY_SPACE = '\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const EDGES = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g'), SPACES = new RegExp(`[${PY_SPACE}]+`);
function strip(s) {
  const n = s.length;
  if (n === 0) return s;
  const a = s.charCodeAt(0), b = s.charCodeAt(n - 1);
  return a > 0x20 && a < 0x7F && b > 0x20 && b < 0x7F ? s : s.replace(EDGES, '');
}
const words = (s) => strip(s).split(SPACES);

function parse_ir(bytes, base) {
  const funcs = [];
  let cur = null, src_line = null;
  // the IR is ASCII but for the names: then one string serves for all the lines
  const text = bytes.every((b) => b < 0x80) ? utf8.decode(bytes) : null;
  for (let pos = 0, end; pos <= bytes.length; pos = end + 1) {
    end = text === null ? bytes.indexOf(10, pos) : text.indexOf('\n', pos);
    if (end < 0) end = bytes.length;
    let start = pos;
    if (bytes[start] === 0 && start < end) {           // the linker aligns the .text of every object file
      while (start < end && bytes[start] === 0) start++;
    }
    const code = text === null ? utf8.decode(bytes.subarray(start, end)) : text.slice(start, end);
    const addr = base + start;
    if (start !== pos && (cur || (code && !code.startsWith('.func '))))
      throw new WasmMatError(`padding inside a function at 0x${addr.toString(16)}`);
    const line = strip(code);
    if (!line) continue;
    const sp = line.indexOf(' ');
    const head = sp < 0 ? line : line.slice(0, sp), rest = sp < 0 ? '' : line.slice(sp + 1);
    if (head === '.func') {
      const name = words(rest)[0];
      cur = { name, addr, params: [], frame: 0, locals: [], vlas: [], vararg: false, file: null, body: [], pyname: '' };
      funcs.push(cur);
      src_line = null;
      continue;
    }
    if (!cur) throw new WasmMatError(`IR outside a function at 0x${addr.toString(16)}: ${line}`);
    if (head[0] !== '.') {
      const args = rest ? rest.split(',') : [];
      for (let i = 0; i < args.length; i++) args[i] = strip(args[i]);
      if (args.length && args[args.length - 1] === 'volatile') args.pop();
      const dot = head.indexOf('.');
      cur.body.push({ addr, op: dot < 0 ? head : head.slice(0, dot), ty: dot < 0 ? '' : head.slice(dot + 1),
        args, text: line, line: src_line });
    } else if (head === '.param') cur.params.push(words(rest));
    else if (head === '.vararg') cur.vararg = true;
    else if (head === '.file') cur.file = cur.file || rest;
    else if (head === '.line') src_line = num(rest);
    else if (head === '.end') { cur.frame = num(rest); cur = null; }
    else if (head === '.local') { const [off, size] = words(rest); cur.locals.push([num(off.slice(1)), num(size)]); }
    else if (head === '.vla') cur.vlas.push(words(rest)[0]);
    else if (MARKERS.includes(head)) cur.body.push({ addr, op: head, ty: '', args: [], text: line, line: src_line });
    else throw new WasmMatError(`${cur.name}: unknown IR at 0x${addr.toString(16)}: ${line}`);
  }
  return funcs;
}

function jump_target(ins) {
  const at = ins.text.indexOf('@');
  return ins.addr + at + 1 + (parseInt(ins.text.slice(at + 1, at + 9), 16) | 0);
}

// The IR type of a function's return: from its ret instructions.
function func_result(f) {
  const tys = new Set();
  for (const ins of f.body) if (ins.op === 'ret' && ins.ty) tys.add(ins.ty);
  if (tys.size > 1)
    throw new WasmMatError(`${f.name}: functions returning several types ([${[...tys].sort().map(repr).join(', ')}]) `
      + 'are not supported in wasm');
  return tys.size ? [...tys][0] : null;
}

const valtype = (ty) => (FLOAT_TYPES.includes(ty) ? F64 : I64);
const restype = (ty) => (ty === 'void' || ty === '' ? [] : [valtype(ty)]);
// A signature as the key of a map: value types are numbers
const sig_key = (params, results) => params.join() + '>' + results.join();
const import_key = (addr, args, keys, ty) => addr + '|' + keys.map((k) => args.get(k).ty).join() + '|' + ty;

// ---------------------------------------------------------------- one function

class FuncGen {
  constructor(gen, fi) {
    this.gen = gen;
    this.fi = fi;
    this.f = fi.f;
    this.c = new Code();
    this.local_types = [];
    this.nparams = fi.wparams.length;
    this.by_key = new Map();
    this.fb = this.new_local(I64);
    this.sp0 = this.new_local(I64);
    this.pc = this.new_local(I32);
    this.insn_index = 0;
    this.va_blocks = new Map();
    this.total = 0;
    this.blocks = [];
    this.sj_site_list = gen.sj_by_func.get(fi.f.addr) || [];
    this.sj_map = new Map(this.sj_site_list.map((s) => [s.insn, s]));
    this.sj_act = this.sj_site_list.length ? this.new_local(I64) : null;
    // a local to hold a pending longjmp while cleanup calls free() with
    // G_LJ cleared (otherwise free() itself sees the pending longjmp and
    // unwinds after its first call to free_remove/free_insert)
    this.lj_save = gen.has_sj && (gen.needs_vla || gen.has_alloca) ? this.new_local(I64) : null;
    const has_alloca = this.f.body.some((ins) => gen.is_alloca(ins));
    this.entry_sp = this.heap_frame = null;
    this.vla_hs = this.vla_vp = this.vla_tmp = this.vla_rec = this.vla_level = null;
    this.vla_found = this.vla_cur = this.vla_marker = this.vla_mark_token = null;
    this.alloc_head = this.alloc_cur = null;
    if (gen.has_alloc) {
      this.entry_sp = this.new_local(I64);
      this.heap_frame = this.new_local(I64);
    }
    if (gen.needs_vla) {
      this.vla_hs = this.new_local(I64);
      this.vla_vp = this.new_local(I64);
      this.vla_tmp = this.new_local(I64);
      this.vla_rec = this.new_local(I64);
      this.vla_level = this.new_local(I64);
      this.vla_found = this.new_local(I32);
      this.vla_cur = this.new_local(I64);
      this.vla_marker = this.new_local(I32);
      this.vla_mark_token = this.new_local(I64);
    }
    if (has_alloca) {
      this.alloc_head = this.new_local(I64);
      this.alloc_cur = this.new_local(I64);
    }
    // arrays alive across setjmp must be tracked even when they fit on the stack
    this.track_vla = this.sj_site_list.length > 0 && this.f.body.some((ins) => ins.op === 'vla');
    // copyable stack: every call site gets a spill of the wasm locals into a
    // shadow frame in linear memory.  --yield-loops inserts a call on every loop
    // back edge, so even a function without calls can suspend there.
    this.cs_mode = gen.copy_stack;
    this.cs_active = this.cs_mode && (gen.yield_loops > 0 || this.f.body.some((ins) => ins.op === 'call'));
    this.loops_yield = gen.yield_loop_idx != null && this.cs_active && !gen.no_yield.has(fi.idx);
    this.cs_fp = this.cs_active ? this.new_local(I64) : null;
    this.cs_resumed = this.cs_active ? this.new_local(I32) : null;
    this.cs_locals = null;
  }

  // ---- locals
  new_local(vt) {
    this.local_types.push(vt);
    this.cs_locals = null;
    return this.nparams + this.local_types.length - 1;
  }

  _key(key, vt) {
    let i = this.by_key.get(key);
    if (i === undefined) this.by_key.set(key, i = this.new_local(vt));
    return i;
  }

  // One i64 local per IR register, for both integers and floats: a float is kept
  // as its f64 bits.  The registers of the IR have no type, and `mov.u64 r4, r1`
  // may move a float: a shared local makes that work.
  ilocal(r) { return this._key(r, I64); }
  arg_i(k) { return this._key('a' + k, I64); }
  tmp_i64(n) { return this._key('t' + n, I64); }
  tmp_f64() { return this._key('tf', F64); }

  get_f(r) { this.c.get(this.ilocal(r)); this.c.op(F64_REINTERPRET_I64); }
  set_f(r) { this.c.op(I64_REINTERPRET_F64); this.c.set(this.ilocal(r)); }
  get_arg_f(k) { this.c.get(this.arg_i(k)); this.c.op(F64_REINTERPRET_I64); }
  set_arg_f(k) { this.c.op(I64_REINTERPRET_F64); this.c.set(this.arg_i(k)); }

  // ---- block structure: [first instruction, end, successors (null: the end of the function)]
  build_blocks() {
    const f = this.f, body = f.body;
    const by_addr = new Map(body.map((ins, i) => [ins.addr, i]));
    const index_of = (a) => {                          // the instruction at a or the first one after
      const i = by_addr.get(a);
      if (i !== undefined) return i;
      let lo = 0, hi = body.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (body[mid].addr < a) lo = mid + 1; else hi = mid; }
      return lo;
    };
    const leader = new Uint8Array(body.length + 1);
    if (body.length) leader[0] = 1;
    for (let i = 0; i < body.length; i++) {
      const ins = body[i], op = ins.op;
      if (op === 'jmp' || op === 'bnz' || op === 'bz') {
        const t = jump_target(ins), tgt = index_of(t);
        if (tgt >= body.length) throw new WasmMatError(`${f.name}: jump to 0x${t.toString(16)} outside the function`);
        leader[tgt] = 1;
        leader[i + 1] = 1;
      } else if (op === 'ret' || op === '.noreturn') leader[i + 1] = 1;
      else if (op === '.switch' || op === '.swdisp' || op === '.endswitch') leader[i] = 1;
      if (this.sj_map.has(i)) leader[i + 1] = 1;       // a longjmp resumes right after the call
      if (this.cs_mode && op === 'call') leader[i] = 1;    // a copyable-stack resume re-executes the call
    }
    const blocks = [], idx_of = new Int32Array(body.length);
    for (let i = 0; i < body.length; i++) {
      if (leader[i]) blocks.push([i, body.length, []]);
      if (leader[i] && blocks.length > 1) blocks[blocks.length - 2][1] = i;
      idx_of[i] = blocks.length - 1;
    }
    for (const [k, blk] of blocks.entries()) {
      const last = body[blk[1] - 1], next = k + 1 < blocks.length ? k + 1 : null;
      if (last.op === 'jmp') blk[2] = [idx_of[index_of(jump_target(last))]];
      else if (last.op === 'bnz' || last.op === 'bz') blk[2] = [idx_of[index_of(jump_target(last))], next];
      else if (last.op !== 'ret' && last.op !== '.noreturn') blk[2] = [next];
    }
    return blocks;
  }

  // A jump into the scope of a variable length array (C11 6.8.6.1p1, 6.8.4.2p2):
  // tcc accepts it, so the IR has to show that every use of an array is reached
  // after the array's slot was filled.
  check_vla_jumps() {
    const body = this.f.body;
    const vla = new Set(this.f.vlas.map((slot) => `[${slot}]`));
    if (!vla.size) return;
    // the slots filled at the end of block k, or the instruction that uses an empty one
    const step = (st, k) => {
      for (let i = this.blocks[k][0]; i < this.blocks[k][1]; i++) {
        const ins = body[i];
        if (ins.op === 'st' && ins.args[1] === 'sp') {
          const slot = ins.args[0], at = st.indexOf(slot);
          st = (at >= 0 ? st.slice(0, at) : st).concat(slot);
        } else if (ins.op === 'ld' && (vla.has(ins.args[1]) || ins.args[0] === 'sp')) {
          const at = st.indexOf(ins.args[1]);
          if (at < 0) return { bad: ins };
          // before a goto everything is given back, its label takes it again
          if (ins.args[0] === 'sp' && !(i && body[i - 1].op === '.goto')) st = st.slice(0, at + 1);
        }
      }
      return { st };
    };
    const entry = new Map([[0, []]]), work = [0];
    while (work.length) {
      const k = work.pop(), out = step(entry.get(k), k).st;
      if (!out) continue;                              // reported below
      for (const t of this.blocks[k][2]) {
        if (t === null) continue;
        const old = entry.get(t);
        // what is filled on every way (in the order of filling)
        const now = old ? old.filter((x) => out.includes(x)) : out;
        if (!old || now.length !== old.length) { entry.set(t, now); work.push(t); }
      }
    }
    for (const k of sortedKeys(entry)) {
      const { bad } = step(entry.get(k), k);
      if (bad)
        throw new WasmMatError(`${this.f.file || '?'}:${bad.line || '?'}: jump into the scope of a variable `
          + `length array (${this.f.name}; C11 6.8.6.1p1, 6.8.4.2p2)`);
    }
  }

  // The va blocks of vararg calls: call -> { size, slots: k -> offset, sentinel }.
  // The word after the last vararg is zeroed by the caller: scanf has no other
  // way to know how many arguments were passed.
  scan_varargs() {
    const blocks = new Map();
    for (const [i, args] of this.call_args_map) {
      const tgt = this.f.body[i].args[1];
      const callee = tgt.startsWith('$') ? this.gen.fi_by_addr.get(hex(tgt.slice(1))) : null;
      if (!callee || !callee.f.vararg) continue;
      const slots = new Map();
      let off = 0;
      for (const k of sortedKeys(args)) {
        if (k < callee.f.params.length) continue;
        const ty = args.get(k).ty;
        slots.set(k, off);
        off += ty.startsWith('b') ? Math.floor((num(ty.slice(1)) + 7) / 8) * 8 : 8;
      }
      blocks.set(i, { size: off + 8, slots, sentinel: off });
    }
    return blocks;
  }

  frame_ir() {
    const f = this.f;
    let need = f.frame;
    for (const [slot] of f.params) need = Math.max(need, -num(slot.slice(1)));
    for (const [off, size] of f.locals) need = Math.max(need, off < 0 ? -off : off + size);
    return align16(need);
  }

  // ---- emitting operands
  norm_int(ty) {
    if (!(ty in INT_TYPES)) return;
    const [bits, signed] = INT_TYPES[ty];
    if (bits === 64) return;
    const c = this.c;
    if (signed) {
      c.op({ 8: I64_EXTEND8_S, 16: I64_EXTEND16_S, 32: I64_EXTEND32_S }[bits]);
    } else {
      c.i64c(2 ** bits - 1); c.op(I64_AND);
    }
  }

  round_f32() {
    this.c.op(F32_DEMOTE_F64);
    this.c.op(F64_PROMOTE_F32);
  }

  push_int(arg, norm = null) {
    const c = this.c;
    if (arg.startsWith('r')) {
      c.get(this.ilocal(arg));
      if (norm != null) {
        this.norm_int(norm);
      }
    } else if (arg.startsWith('#')) {
      let v = num(arg.slice(1));
      if (norm != null && (norm in INT_TYPES)) {
        v = norm_const(v, norm);
      }
      c.i64c(v);
    } else if (arg.startsWith('$')) {
      c.i64c(hex(arg.slice(1)));
    } else {
      throw new WasmMatError(`${this.f.name}: bad integer operand ${repr(arg)}`);
    }
  }

  push_float(arg) {
    const c = this.c;
    if (arg.startsWith('r')) {
      this.get_f(arg);
    } else if (arg.startsWith('#f:')) {
      c.f64c(float_const_value(arg.slice(3)));
    } else if (arg.startsWith('#')) {
      c.f64c(num(arg.slice(1)));
    } else {
      throw new WasmMatError(`${this.f.name}: bad float operand ${repr(arg)}`);
    }
  }

  push_frame_addr(off) {
    // i32 address of frame + off.
    const c = this.c;
    c.get(this.fb); c.i64c(off); c.op(I64_ADD); c.op(I32_WRAP_I64);
  }

  push_frame_ptr(off) {
    // i64 address of frame + off.
    const c = this.c;
    c.get(this.fb); c.i64c(off); c.op(I64_ADD);
  }

  push_float_typed(ty, arg) {
    // Push a float operand ready for a ty operation (f32 values on the f32 stack).
    this.push_float(arg);
    if (ty === 'f32') {
      this.c.op(F32_DEMOTE_F64);
    }
  }

  push_arg_local(ty, k) {
    if (FLOAT_TYPES.includes(ty)) this.get_arg_f(k);
    else this.c.get(this.arg_i(k));
  }

  // ---- prologue / epilogue
  prologue() {
    const c = this.c;
    c.gget(G_SP); c.set(this.fb);
    if (this.total > 0 && this.gen.has_alloc) {
      // a frame that does not fit above the stack reserve goes to the
      // heap: the program stack stays where the caller left it, so the
      // C stack limit of wasm does not decide how deep C recursion goes
      c.gget(G_SP); c.set(this.entry_sp); c.get(this.fb); c.i64c(this.total); c.op(I64_SUB); c.set(this.sp0);
      if (!ALLOC_INTERNAL_FUNCS.includes(this.f.name)) {
        // keep STACK_RESERVE bytes of stack above the data segment for
        // libc helpers (malloc/free and friends) called from this frame
        c.get(this.sp0); c.gget(G_SL); c.i64c(STACK_RESERVE); c.op(I64_ADD); c.op(I64_LT_S); c.op(IF, VOID);
        c.i64c(this.total); c.op(CALL); c.u(this.gen.malloc_idx); c.set(this.heap_frame);
        c.get(this.heap_frame); c.i64c(this.total); c.op(I64_ADD); c.set(this.fb); c.get(this.heap_frame);
        c.set(this.sp0); c.op(ELSE); c.get(this.sp0); c.gset(G_SP); c.op(END);
      } else {
        c.get(this.sp0); c.gset(G_SP);
      }
      for (let off = 0; off < this.total; off += 8) {
        c.get(this.sp0); c.op(I32_WRAP_I64); c.i64c(0); c.mem(I64_STORE, 3, off);
      }
    } else if (this.total > 0) {
      c.get(this.fb); c.i64c(this.total); c.op(I64_SUB); c.set(this.sp0); c.get(this.sp0); c.gget(G_SL);
      c.op(I64_LT_S); c.op(IF, VOID, UNREACHABLE, END); c.get(this.sp0); c.gset(G_SP);
      for (let off = 0; off < this.total; off += 8) {
        c.get(this.sp0); c.op(I32_WRAP_I64); c.i64c(0); c.mem(I64_STORE, 3, off);
      }
    }
    for (const [k, [slot, ty]] of this.f.params.entries()) {
      const off = num(slot.slice(1));
      this.push_frame_addr(off);
      c.get(k);
      if (FLOAT_TYPES.includes(ty)) {
        if (ty === 'f32') { c.op(F32_DEMOTE_F64); c.mem(F32_STORE, 2, 0); }
        else { c.mem(F64_STORE, 3, 0); }
      } else {
        this.norm_int(ty);
        const [bits] = INT_TYPES[ty];
        c.mem(STORES[bits], log2(bits / 8), 0);
      }
    }
    if (this.sj_act != null) {
      // register this setjmp activation so a longjmp can be told apart
      // from a longjmp to a dead frame
      c.op(CALL); c.u(this.gen.sj_enter_idx); c.set(this.sj_act);
    }
  }

  _lj_save_clear() {
    if (this.lj_save == null) return;
    const c = this.c;
    c.gget(G_LJ); c.set(this.lj_save); c.i64c(0); c.gset(G_LJ);
  }

  _lj_restore() {
    if (this.lj_save == null) return;
    const c = this.c;
    c.get(this.lj_save); c.gset(G_LJ);
  }

  _free_vla_list() {
    if (this.gen.free_idx == null) return;
    const c = this.c;
    c.op(BLOCK, VOID); c.op(LOOP, VOID); c.get(this.vla_hs); c.op(I64_EQZ); c.op(BR_IF); c.u(1);
    c.get(this.vla_hs); c.set(this.vla_cur); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 0);
    c.set(this.vla_hs); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 24); c.op(CALL);
    c.u(this.gen.free_idx); c.get(this.vla_cur); c.op(CALL); c.u(this.gen.free_idx); c.op(BR); c.u(0);
    c.op(END); c.op(END);
  }

  _free_alloca_list() {
    if (this.gen.free_idx == null) return;
    const c = this.c;
    c.op(BLOCK, VOID); c.op(LOOP, VOID); c.get(this.alloc_head); c.op(I64_EQZ); c.op(BR_IF); c.u(1);
    c.get(this.alloc_head); c.set(this.alloc_cur); c.get(this.alloc_cur); c.op(I32_WRAP_I64);
    c.mem(I64_LOAD, 3, 0); c.set(this.alloc_head); c.get(this.alloc_cur); c.op(CALL); c.u(this.gen.free_idx);
    c.op(BR); c.u(0); c.op(END); c.op(END);
  }

  emit_epilogue() {
    const c = this.c;
    if (this.sj_act != null) {
      // sj_leave in the epilogue: every exit path (including an unwinding
      // return) drops this activation
      c.get(this.sj_act); c.op(CALL); c.u(this.gen.sj_leave_idx);
    }
    if (this.vla_hs != null || this.alloc_head != null || (this.total > 0 && this.gen.has_alloc)) {
      this._lj_save_clear();
    }
    if (this.vla_hs != null) {
      this._free_vla_list();
    }
    if (this.alloc_head != null) {
      this._free_alloca_list();
    }
    if (this.total > 0 && this.gen.has_alloc) {
      c.get(this.heap_frame); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID); c.get(this.heap_frame); c.op(CALL);
      c.u(this.gen.free_idx); c.op(END);
    }
    if (this.vla_hs != null || this.alloc_head != null || (this.total > 0 && this.gen.has_alloc)) {
      this._lj_restore();
    }
    if (this.total > 0) {
      if (this.gen.has_alloc) c.get(this.entry_sp);
      else c.get(this.fb);
      c.gset(G_SP);
    }
    if (this.cs_active) {
      c.get(this.cs_fp); c.gset(G_CS_TOP);
    }
  }

  emit_return_default() {
    this.emit_epilogue();
    this.emit_default_value();
  }

  emit_default_value() {
    const c = this.c;
    if (this.fi.res_vt == null) {
      c.op(RETURN);
    } else if (this.fi.res_vt === F64) { c.f64c(0); c.op(RETURN); }
    else { c.i64c(0); c.op(RETURN); }
  }

  // ---- copyable-stack instrumentation (--copy-stack)
  // Every wasm local the body can use is made before any code: blocks are emitted
  // in reverse order, and a local made later would be missing from the spills of
  // the blocks emitted earlier.
  cs_preallocate_locals() {
    let maxarg = -1;
    for (const ins of this.f.body) {
      for (let i = ins.args.length - 1; i >= 0; i--) {
        const a = ins.args[i];
        if (/^r\d+$/.test(a)) this.ilocal(a);
        else if (ins.op === 'arg' && /^#\d+$/.test(a)) maxarg = Math.max(maxarg, num(a.slice(1)));
      }
    }
    for (let k = 0; k <= maxarg; k++) this.arg_i(k);
    this.tmp_i64(0);
    this.tmp_i64(1);
    this.tmp_f64();
  }

  // Wasm locals spilled into the shadow frame, in a stable order: [index, type]
  cs_frame_locals() {
    if (this.cs_locals) return this.cs_locals;
    const out = this.fi.wparams.map((vt, k) => [k, vt]);
    for (const [j, vt] of this.local_types.entries()) {
      const idx = this.nparams + j;
      if (idx !== this.cs_fp && idx !== this.cs_resumed) out.push([idx, vt]);
    }
    return this.cs_locals = out;
  }

  cs_frame_size() {
    return 16 + (8 * this.cs_frame_locals().length);
  }

  _emit_cs_store_locals() {
    const c = this.c;
    c.get(this.cs_fp); c.op(I32_WRAP_I64); c.gget(G_SP); c.mem(I64_STORE, 3, 8);
    for (const [k, [idx, ty]] of this.cs_frame_locals().entries()) {
      c.get(this.cs_fp); c.op(I32_WRAP_I64); c.get(idx);
      if (ty === F64) {
        c.op(I64_REINTERPRET_F64);
      } else if (ty === F32) {
        c.op(I64_EXTEND_I32_U);
      } else if (ty === I32) {
        c.op(I64_EXTEND_I32_U);
      }
      c.mem(I64_STORE, 3, (16 + (8 * k)));
    }
  }

  emit_cs_entry() {
    // Restore a saved frame when resuming, otherwise run the normal
    // prologue and reserve this call's shadow frame.
    const c = this.c;
    const fsize = this.cs_frame_size();
    const fid = this.fi.idx;
    // G_CS_CUR != 0 and the frame at it belongs to this function
    c.gget(G_CS_CUR); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID); c.gget(G_CS_CUR); c.set(this.cs_fp);
    c.get(this.cs_fp); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 0); c.i64c(fid); c.op(I64_EQ); c.op(IF, VOID);
    // restore G_SP and every local from the shadow frame
    c.get(this.cs_fp); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 8); c.gset(G_SP);
    for (const [k, [idx, ty]] of this.cs_frame_locals().entries()) {
      c.get(this.cs_fp); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, (16 + (8 * k)));
      if (ty === F64) {
        c.op(F64_REINTERPRET_I64);
      } else if (ty === I32) {
        c.op(I32_WRAP_I64);
      }
      c.set(idx);
    }
    c.get(this.cs_fp); c.i64c(fsize); c.op(I64_ADD); c.gset(G_CS_CUR); c.gget(G_CS_CUR); c.gget(G_CS_TOP);
    c.op(I64_EQ); c.op(IF, VOID); c.i64c(0); c.gset(G_CS_CUR); c.op(END); c.i32c(1); c.set(this.cs_resumed);
    c.op(END); c.op(END);
    // normal entry: build the C frame, then reserve a shadow frame
    c.get(this.cs_resumed); c.op(I32_EQZ); c.op(IF, VOID);
    this.prologue();
    c.gget(G_CS_TOP); c.set(this.cs_fp); c.get(this.cs_fp); c.op(I32_WRAP_I64); c.i64c(fid);
    c.mem(I64_STORE, 3, 0); c.gget(G_CS_TOP); c.i64c(fsize); c.op(I64_ADD); c.gset(G_CS_TOP); c.op(END);
  }

  emit_cs_save(block_idx) {
    // Spill the frame before a call: the call instruction writes its
    // result into a local, and that local may be one of the call's inputs
    // (tinycc reuses the argument register for the result), so the state to
    // re-execute the call on resume must be the state before it, not after.
    const c = this.c;
    c.i32c(block_idx); c.set(this.pc);
    this._emit_cs_store_locals();
  }

  emit_cs_after_call() {
    // If the call suspended, return a default value; the frame was
    // already spilled by emit_cs_save before the call.
    const c = this.c;
    c.gget(G_CS_SUSP); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID);
    this.emit_default_value();
    c.op(END);
  }

  emit_loop_yield(target_block) {
    // --yield-loops N: decrement the global loop budget on a backward
    // branch and, when it reaches zero, save this frame (pc = loop target)
    // and ask the host to yield.  The host suspends the process, the
    // scheduler returns to the event loop and resumes it at the loop
    // header.  The code after the call is the normal (not suspended) path.
    const c = this.c;
    const budget = this.gen.yield_loops;
    c.gget(G_LOOP_BUDGET); c.i64c(1); c.op(I64_SUB); c.gset(G_LOOP_BUDGET); c.gget(G_LOOP_BUDGET);
    c.op(I64_EQZ); c.op(IF, VOID); c.i64c(budget); c.gset(G_LOOP_BUDGET); c.i32c(target_block); c.set(this.pc);
    this._emit_cs_store_locals();
    c.op(CALL); c.u(this.gen.yield_loop_idx); c.gget(G_CS_SUSP); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID);
    this.emit_default_value();
    c.op(END); c.op(END);
  }

  // ---- compiling
  compile() {
    const f = this.f;
    this.blocks = this.build_blocks();
    this.check_vla_jumps();
    this.block_of = new Map();
    for (const [k, blk] of this.blocks.entries()) for (let i = blk[0]; i < blk[1]; i++) this.block_of.set(i, k);
    for (const site of this.sj_site_list) {
      const k = this.block_of.get(site.insn + 1);
      site.block = k === undefined ? null : k;
    }
    if (this.sj_site_list.length) this.check_setjmp();
    this.call_args_map = scan_args(f);
    let off = this.frame_ir();
    for (const [i, va] of this.scan_varargs()) {       // below the IR frame, in the order of the calls
      off += va.size;
      this.va_blocks.set(i, { off: -off, slots: va.slots, sentinel: va.sentinel });
    }
    this.total = align16(off);
    const c = this.c;
    if (this.cs_active) {
      // the body first, then the restore/normal entry code in front of it
      this.cs_preallocate_locals();
      const body = this.c = new Code();
      this.emit_machine();
      this.c = c;
      this.emit_cs_entry();
      c.raw(body.bytes());
    } else {
      this.prologue();
      const last = f.body.at(-1);
      if (this.blocks.length === 1 && !this.gen.has_sj && !['jmp', 'bnz', 'bz'].includes(last.op)) this.emit_block(0);
      else this.emit_machine();
    }
    c.op(END);
  }

  emit_machine() {
    const c = this.c;
    const K = this.blocks.length;
    // block $exit; loop $dispatch; block $b0; ...; block $b(K-1);
    // local.get $pc; br_table K-1..0 0;
    // end; <code of block K-1>; end; <code of block K-2>; ...; end; <code of block 0>;
    // end; end
    // Branching to the label of block i lands right after its `end`,
    // i.e. at the start of block i's code; `br` to $dispatch from the code
    // of block i has depth i (i + 1 inside an `if`).
    c.op(BLOCK, VOID); c.op(LOOP, VOID);
    for (let _ = 0; _ < K; _++) {
      c.op(BLOCK, VOID);
    }
    c.get(this.pc); c.op(BR_TABLE); c.u(K);
    for (let i = 0; i < K; i++) {
      c.u(((K - 1) - i));
    }
    c.u(0);
    for (let i = K - 1; i >= 0; i--) {
      c.op(END);
      this.emit_block(i);
    }
    c.op(END);   // loop
    c.op(END);   // exit
    if (this.fi.res_vt != null) {
      // the dispatch loop never exits by falling out; satisfy validation
      c.op(UNREACHABLE);
    }
  }

  emit_block(i) {
    const blk = this.blocks[i];
    const body = this.f.body;
    const c = this.c;
    for (let j = blk[0]; j < blk[1]; j++) {
      this.insn_index = j;
      if (this.cs_active && body[j].op === 'call') {
        this.emit_cs_save(i);
      }
      this.emit_insn(body[j]);
      if (this.cs_active && body[j].op === 'call') {
        this.emit_cs_after_call();
      }
      if (this.gen.has_sj && body[j].op === 'call') {
        // a longjmp may have been delivered by this call
        this.emit_lj_check(i);
      }
    }
    const last = blk[1] > blk[0] ? body[blk[1] - 1] : null;
    const op = last != null ? last.op : null;
    if (op === 'jmp') {
      if (this.loops_yield && blk[2][0] <= i) {
        this.emit_loop_yield(blk[2][0]);
      }
      c.i32c(blk[2][0]); c.set(this.pc); c.op(BR); c.u(i);
    } else if (op === 'bnz' || op === 'bz') {
      this.push_int(last.args[0]);
      c.op(I64_EQZ); c.op(IF, VOID);
      if (op === 'bz') {
        if (this.loops_yield && blk[2][0] <= i) {
          this.emit_loop_yield(blk[2][0]);
        }
        c.i32c(blk[2][0]); c.set(this.pc);
      } else {
        this.emit_fall(blk[2][1], i + 1);
      }
      c.op(ELSE);
      if (op === 'bz') {
        this.emit_fall(blk[2][1], i + 1);
      } else {
        if (this.loops_yield && blk[2][0] <= i) {
          this.emit_loop_yield(blk[2][0]);
        }
        c.i32c(blk[2][0]); c.set(this.pc);
      }
      c.op(END); c.op(BR); c.u(i);
    } else if (op === 'ret' || op === '.noreturn') {
    } else {
      this.emit_fall((blk[2].length ? blk[2][0] : null), i);
    }
  }

  emit_fall(nxt, depth) {
    if (nxt == null) {
      this.emit_return_default();
    } else {
      const c = this.c;
      c.i32c(nxt); c.set(this.pc); c.op(BR); c.u(depth);
    }
  }

  // ---- setjmp validation (ISO C 7.13.1.1)
  _ins_dst(ins) {
    if (['st', 'ret', 'jmp', 'bnz', 'bz', 'copy', 'arg'].includes(ins.op) || MARKERS.includes(ins.op)) return null;
    return ins.args.length && ins.args[0] !== 'sp' ? ins.args[0] : null;
  }

  _src_operands(ins) {
    const { op, args } = ins;
    let from;
    if (op === 'st' || op === 'copy') from = args.slice(0, 2);
    else if (op === 'ret' || op === 'bnz' || op === 'bz' || op === 'claim') from = args.slice(0, 1);
    else if (op === 'jmp' || MARKERS.includes(op)) from = [];
    else from = args.slice(1);
    return from.map(unbracket).filter((a) => a.startsWith('r'));
  }

  // setjmp may only be a whole expression statement, or the controlling expression
  // of if/switch/while/do/for, alone, under `!`, or compared with an integer
  // constant.  Anything else is UB and a compile error here: values computed before
  // the setjmp would be live across it, or its value would be stored, computed with
  // or passed on.
  check_setjmp() {
    const body = this.f.body, n = this.blocks.length;
    const succs = this.blocks.map((blk) => blk[2].filter((t) => t !== null));
    const use = [], defs = [], live_in = [], live_out = [];
    for (const blk of this.blocks) {
      const u = new Set(), d = new Set();
      for (let i = blk[0]; i < blk[1]; i++) {
        for (const r of this._src_operands(body[i])) if (!d.has(r)) u.add(r);
        const dst = this._ins_dst(body[i]);
        if (dst && dst.startsWith('r')) d.add(dst);
      }
      use.push(u); defs.push(d); live_in.push(new Set()); live_out.push(new Set());
    }
    for (let changed = true; changed;) {
      changed = false;
      for (let k = n - 1; k >= 0; k--) {
        const out = new Set();
        for (const t of succs[k]) for (const r of live_in[t]) out.add(r);
        const inn = new Set(use[k]);
        for (const r of out) if (!defs[k].has(r)) inn.add(r);
        // the sets only grow
        if (out.size !== live_out[k].size || inn.size !== live_in[k].size) {
          live_out[k] = out; live_in[k] = inn;
          changed = true;
        }
      }
    }
    const leaders = new Set(this.blocks.map((blk) => blk[0]));
    for (const site of this.sj_site_list) {
      const i = site.insn, ins = body[i];
      const where = (ins.line ? ins.line : '0x' + ins.addr.toString(16)) + ': setjmp';
      const k = this.block_of.get(i + 1);
      const live = new Set(k === undefined ? [] : live_in[k]);
      live.delete(ins.args[0]);
      if (live.size)
        throw new WasmMatError(`${where} inside an expression (${this.f.name}): ISO C 7.13.1.1 `
          + 'allows it only as a whole controlling expression or statement (UB)');
      // follow the value: copies, compares with a constant, branches
      const work = [[i + 1, new Set([ins.args[0]]), new Set()]], seen = new Set();
      while (work.length) {
        let [j, val, flag] = work.pop();
        const key = j + '|' + [...val].sort().join() + '|' + [...flag].sort().join();
        if (seen.has(key) || j >= body.length) continue;
        seen.add(key);
        while (val.size || flag.size) {
          const x = body[j], srcs = this._src_operands(x), d = this._ins_dst(x);
          const used = srcs.filter((r) => val.has(r) || flag.has(r));
          const nval = new Set(val), nflag = new Set(flag);
          if (d) { nval.delete(d); nflag.delete(d); }
          if (used.length) {
            const other = x.args.slice(1).filter((a) => !used.includes(a));
            if (x.op === 'mov' && srcs.length === 1 && val.has(srcs[0])) nval.add(d);
            else if (CMP_OPS.includes(x.op) && !FLOAT_TYPES.includes(x.ty) && used.length === 1 && other.length
                && other[0].startsWith('#') && !other[0].startsWith('#f')) nflag.add(d);
            else if (x.op !== 'bz' && x.op !== 'bnz')
              throw new WasmMatError(`${where} whose value is used by \`${x.text}\` `
                + `(${this.f.name}): ISO C 7.13.1.1 allows its value only as a `
                + 'controlling expression, alone, under `!` or compared with an integer constant (UB)');
          }
          val = nval; flag = nflag;
          if (['jmp', 'bz', 'bnz', 'ret'].includes(x.op) || leaders.has(j + 1)) {
            for (const t of succs[this.block_of.get(j)]) work.push([this.blocks[t][0], val, flag]);
            break;
          }
          j++;
        }
      }
    }
  }

  emit_return_value_local(r) {
    // Return from the function with the value of IR register r, as the
    // function's result type (used when a setjmp site is the last thing).
    this.emit_epilogue();
    const ty = this.fi.result_ir;
    const c = this.c;
    if (ty != null) {
      if (FLOAT_TYPES.includes(ty)) {
        this.push_float(r);
        if (ty === 'f32') {
          this.round_f32();
        }
      } else {
        this.push_int(r, ty);
      }
    }
    c.op(RETURN);
  }

  _emit_vla_jump(ins) {
    // longjmp resumes here: arrays alive at the setjmp must still be alive.
    const c = this.c;
    // target = env[24] (the VLA list saved by setjmp)
    c.gget(G_LJ); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 24);
    c.set(this.vla_level);   // the record id saved by setjmp (0: none)
    this._lj_save_clear();
    c.get(this.vla_hs); c.set(this.vla_cur); c.i32c(0); c.set(this.vla_found); c.op(BLOCK, VOID);
    c.op(LOOP, VOID); c.get(this.vla_cur); c.op(I64_EQZ); c.op(BR_IF); c.u(1); c.get(this.vla_cur);
    c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 32); c.get(this.vla_level); c.op(I64_EQ); c.op(IF, VOID); c.i32c(1);
    c.set(this.vla_found); c.op(BR); c.u(2); c.op(END); c.get(this.vla_cur); c.op(I32_WRAP_I64);
    c.mem(I64_LOAD, 3, 0);
    c.set(this.vla_rec);   // next record
    if (this.gen.free_idx != null) {
      c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 24); c.set(this.vla_tmp); c.get(this.vla_tmp);
      c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID); c.get(this.vla_tmp); c.op(CALL); c.u(this.gen.free_idx);
      c.op(END); c.get(this.vla_cur); c.op(CALL); c.u(this.gen.free_idx);
    }
    c.get(this.vla_rec); c.set(this.vla_cur); c.op(BR); c.u(0); c.op(END); c.op(END);
    // no VLA alive at setjmp: all newer records were freed above
    c.get(this.vla_level); c.op(I64_EQZ); c.op(IF, VOID); c.i32c(1); c.set(this.vla_found); c.op(END);
    c.get(this.vla_found); c.op(I32_EQZ); c.op(IF, VOID);
    this._die(4, '#0', '#0', ins);
    c.op(END); c.get(this.vla_cur); c.set(this.vla_hs);
    // restore the stack pointer saved at setjmp; newer stack VLAs were
    // freed above, and without this the stack would leak on every longjmp
    if (this.lj_save != null) {
      c.get(this.lj_save); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 32); c.gset(G_SP);
    }
    this._lj_restore();
  }

  emit_setjmp(site) {
    // setjmp(env): write (activation, site id, frame base) into the jmp_buf
    // and produce 0.  A longjmp fills the module globals; the check after
    // each call compares the activation and the site id and resumes here.
    const c = this.c;
    for (const [off, val] of [[0, null], [8, site.id], [16, null]]) {
      c.get(this.arg_i(0)); c.op(I32_WRAP_I64);
      if (off === 0) {
        c.get(this.sj_act);
      } else if (off === 8) c.i64c(val);
      else c.get(this.fb);
      c.mem(I64_STORE, 3, off);
    }
    if (this.track_vla && this.vla_hs != null) {
      // remember the id of the newest VLA record alive at setjmp
      c.i64c(0); c.set(this.vla_tmp); c.get(this.vla_hs); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID);
      c.get(this.vla_hs); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 32); c.set(this.vla_tmp); c.op(END);
      c.get(this.arg_i(0)); c.op(I32_WRAP_I64); c.get(this.vla_tmp); c.mem(I64_STORE, 3, 24);
    }
    c.get(this.arg_i(0)); c.op(I32_WRAP_I64); c.gget(G_SP); c.mem(I64_STORE, 3, 32); c.i64c(0);
    c.set(this.ilocal(site.dst));
  }

  emit_lj_check(i) {
    // If a longjmp is pending: resume at this function's matching setjmp
    // site, or (no site here) unwind, returning a default value.
    const c = this.c;
    c.gget(G_LJ); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID);
    if (this.sj_site_list.length) {
      for (const site of this.sj_site_list) {
        c.gget(G_LJ); c.op(I32_WRAP_I64);
        c.mem(I64_LOAD, 3, 0);   // env[0] == this activation
        c.get(this.sj_act); c.op(I64_EQ); c.gget(G_LJ); c.op(I32_WRAP_I64);
        c.mem(I64_LOAD, 3, 8);   // env[8] == this site
        c.i64c(site.id); c.op(I64_EQ); c.op(I32_AND); c.op(IF, VOID);
        if (this.track_vla) {
          this._emit_vla_jump(this.f.body[i]);
        }
        c.gget(G_LJV); c.set(this.ilocal(site.dst)); c.i64c(0); c.gset(G_LJ);
        if (site.block != null) { c.i32c(site.block); c.set(this.pc); c.op(BR); c.u(i + 2); }
        else { this.emit_return_value_local(site.dst); }
        c.op(END);
      }
      // a longjmp to a frame outside this function: unwind to the caller
      this.emit_return_default();
    } else {
      this.emit_return_default();
    }
    c.op(END);
  }

  // ---- VLA / alloca helpers
  _emit_vla_resolve_marker() {
    const c = this.c;
    if (this.vla_marker == null) return;
    c.get(this.vla_marker); c.op(IF, VOID); c.get(this.vla_mark_token); c.set(this.vla_tmp);
    this._emit_vla_back();
    c.op(END);
  }

  _emit_vla_goto() {
    const c = this.c;
    // a goto does not free the arrays it may still need at its target:
    // keep the list, remember the token, and resolve it at the next use.
    c.get(this.vla_tmp); c.set(this.vla_level); c.get(this.vla_hs); c.set(this.vla_cur); c.op(BLOCK, VOID);
    c.op(LOOP, VOID); c.get(this.vla_cur); c.op(I64_EQZ); c.op(BR_IF); c.u(1); c.get(this.vla_cur);
    c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 8); c.get(this.vla_tmp); c.op(I64_EQ); c.op(IF, VOID);
    c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 16); c.set(this.vla_level); c.op(BR); c.u(2);
    c.op(END); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 0); c.set(this.vla_cur); c.op(BR);
    c.u(0); c.op(END); c.op(END); c.get(this.vla_level); c.gset(G_SP); c.i32c(1); c.set(this.vla_marker);
    c.get(this.vla_tmp); c.set(this.vla_mark_token);
  }

  _die(kind, a, b, ins) {
    // Runtime diagnostic through the host, then trap.
    //
    // kind: 1 = VLA with <= 0 elements; 2 = VLA size does not fit;
    // 3 = VLA out of memory; 4 = VLA left before longjmp.
    const c = this.c;
    c.i64c(kind);
    this.push_int(a);
    this.push_int(b);
    c.i64c(this.gen.where_id(this.f, ins)); c.op(CALL); c.u(this.gen.die_idx); c.op(UNREACHABLE);
  }

  _emit_vla_push_record(array_local, block_local, a, ins, level_local = null) {
    // Push a VLA record [next, array, level, block, id] onto vla_hs.
    const c = this.c;
    c.i64c(40); c.op(CALL); c.u(this.gen.malloc_idx); c.set(this.vla_cur); c.get(this.vla_cur); c.op(I64_EQZ);
    c.op(IF, VOID);
    this._die(3, a[1], '#0', ins);
    c.op(END);
    // unique id: a freed record can be reallocated at the same address
    c.gget(G_VLA_SEQ); c.i64c(1); c.op(I64_ADD); c.gset(G_VLA_SEQ); c.get(this.vla_cur); c.op(I32_WRAP_I64);
    c.get(this.vla_hs); c.mem(I64_STORE, 3, 0); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.get(array_local);
    c.mem(I64_STORE, 3, 8); c.get(this.vla_cur); c.op(I32_WRAP_I64);
    if (level_local == null) c.gget(G_SP);
    else c.get(level_local);
    c.mem(I64_STORE, 3, 16); c.get(this.vla_cur); c.op(I32_WRAP_I64);
    if (block_local == null) c.i64c(0);
    else c.get(block_local);
    c.mem(I64_STORE, 3, 24); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.gget(G_VLA_SEQ);
    c.mem(I64_STORE, 3, 32); c.get(this.vla_cur); c.set(this.vla_hs);
  }

  _emit_vla(ins) {
    const c = this.c;
    const a = ins.args;
    const align = Math.max(num(a[2].slice(1)), 16);
    this._emit_vla_resolve_marker();
    // p = (sp - n) & -align
    c.gget(G_SP);
    this.push_int(a[1]);
    c.op(I64_SUB); c.i64c(-align); c.op(I64_AND); c.set(this.vla_tmp);
    if (this.gen.malloc_idx == null) {
      // no allocator linked: stack only, like a fixed frame
      c.get(this.vla_tmp); c.gget(G_SL); c.op(I64_LT_S); c.op(IF, VOID, UNREACHABLE, END); c.get(this.vla_tmp);
      c.gset(G_SP); c.set(this.vla_vp);
      return;
    }
    // stack if n <= FRAME_LIMIT and p >= stack_limit
    this.push_int(a[1]);
    c.i64c(FRAME_LIMIT); c.op(I64_LE_S); c.get(this.vla_tmp); c.gget(G_SL); c.op(I64_GE_S); c.op(I32_AND);
    c.op(IF, VOID); c.gget(G_SP); c.set(this.vla_rec); c.get(this.vla_tmp); c.gset(G_SP); c.get(this.vla_tmp);
    c.set(this.vla_vp);
    if (this.track_vla) {
      this._emit_vla_push_record(this.vla_tmp, null, a, ins, this.vla_rec);
    }
    c.op(ELSE);
    // heap: block = malloc(n + align)
    this.push_int(a[1]);
    c.i64c(align); c.op(I64_ADD); c.op(CALL); c.u(this.gen.malloc_idx);
    c.set(this.vla_rec);   // block
    c.get(this.vla_rec); c.op(I64_EQZ); c.op(IF, VOID);
    this._die(3, a[1], '#0', ins);
    c.op(END);
    // p = (block + align - 1) & -align
    c.get(this.vla_rec); c.i64c(align - 1); c.op(I64_ADD); c.i64c(-align); c.op(I64_AND); c.set(this.vla_tmp);
    c.get(this.vla_tmp); c.set(this.vla_vp);
    // record: [next, array, level, block]
    this._emit_vla_push_record(this.vla_vp, this.vla_rec, a, ins);
    c.op(END);
  }

  _emit_vla_save() {
    const c = this.c;
    this._emit_vla_resolve_marker();
    c.gget(G_SP); c.set(this.vla_tmp);
    if (this.gen.free_idx == null) return;
    c.get(this.vla_hs); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID); c.get(this.vla_hs); c.op(I32_WRAP_I64);
    c.mem(I64_LOAD, 3, 16); c.gget(G_SP); c.op(I64_EQ); c.op(IF, VOID); c.get(this.vla_hs); c.op(I32_WRAP_I64);
    c.mem(I64_LOAD, 3, 8); c.set(this.vla_tmp); c.op(END); c.op(END);
  }

  _emit_vla_back() {
    const c = this.c;
    c.i32c(0); c.set(this.vla_marker);
    if (this.gen.free_idx == null) {
      c.get(this.vla_tmp); c.gset(G_SP);
      return;
    }
    // find the array (or the saved sp) in the heap records
    c.get(this.vla_tmp); c.set(this.vla_level); c.i32c(0); c.set(this.vla_found); c.get(this.vla_hs);
    c.set(this.vla_cur); c.op(BLOCK, VOID); c.op(LOOP, VOID); c.get(this.vla_cur); c.op(I64_EQZ); c.op(BR_IF);
    c.u(1); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 8); c.get(this.vla_tmp); c.op(I64_EQ);
    c.op(IF, VOID); c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 16); c.set(this.vla_level);
    c.i32c(1); c.set(this.vla_found); c.op(BR); c.u(2); c.op(END); c.get(this.vla_cur); c.op(I32_WRAP_I64);
    c.mem(I64_LOAD, 3, 0); c.set(this.vla_cur); c.op(BR); c.u(0); c.op(END); c.op(END);
    // free the records newer than the target
    c.op(BLOCK, VOID); c.op(LOOP, VOID); c.get(this.vla_hs); c.op(I64_EQZ); c.op(BR_IF); c.u(1);
    c.get(this.vla_found); c.op(IF, VOID); c.get(this.vla_hs); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 8);
    c.get(this.vla_tmp); c.op(I64_EQ); c.op(IF, VOID); c.op(BR); c.u(3); c.op(END); c.op(ELSE);
    c.get(this.vla_hs); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 16); c.get(this.vla_tmp); c.op(I64_GT_S);
    c.op(IF, VOID); c.op(BR); c.u(3); c.op(END); c.op(END); c.get(this.vla_hs); c.set(this.vla_cur);
    c.get(this.vla_cur); c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 0); c.set(this.vla_hs); c.get(this.vla_cur);
    c.op(I32_WRAP_I64); c.mem(I64_LOAD, 3, 24); c.op(CALL); c.u(this.gen.free_idx); c.get(this.vla_cur);
    c.op(CALL); c.u(this.gen.free_idx); c.op(BR); c.u(0); c.op(END); c.op(END); c.get(this.vla_level);
    c.gset(G_SP);
  }

  _emit_alloca(ins) {
    const c = this.c;
    if (this.gen.malloc_idx == null) {
      // no allocator linked: stack only
      c.gget(G_SP); c.get(this.arg_i(0)); c.op(I64_SUB); c.i64c(-16); c.op(I64_AND); c.set(this.alloc_cur);
      c.get(this.alloc_cur); c.gget(G_SL); c.op(I64_LT_S); c.op(IF, VOID, UNREACHABLE, END);
      c.get(this.alloc_cur); c.gset(G_SP); c.get(this.alloc_cur);
      return;
    }
    c.get(this.arg_i(0)); c.i64c(16); c.op(I64_ADD); c.op(CALL); c.u(this.gen.malloc_idx);
    c.set(this.alloc_cur); c.get(this.alloc_cur); c.op(I64_EQZ); c.op(IF, VOID, UNREACHABLE, END);
    c.get(this.alloc_cur); c.op(I32_WRAP_I64); c.get(this.alloc_head); c.mem(I64_STORE, 3, 0);
    c.get(this.alloc_cur); c.set(this.alloc_head); c.get(this.alloc_cur); c.i64c(16); c.op(I64_ADD);
  }

  emit_insn(ins) {
    const op = ins.op, ty = ins.ty, a = ins.args;
    const c = this.c;
    if (['.switch', '.swdisp', '.endswitch', '.goto'].includes(op)) return;
    if (op === '.noreturn') {
      c.op(UNREACHABLE);
      return;
    }
    if (op === 'jmp' || op === 'bnz' || op === 'bz') return;
    if (op === 'mov') {
      if (FLOAT_TYPES.includes(ty)) {
        this.push_float(a[1]);
        this.set_f(a[0]);
      } else {
        if (a[1].startsWith('#') || a[1].startsWith('$')) this.push_int(a[1], ty);
        else this.push_int(a[1]);
        c.set(this.ilocal(a[0]));
      }
      return;
    }
    if (op === 'ld') {
      if (a[0] === 'sp') {
        if (this.vla_hs == null) {
          throw new WasmMatError(`${this.f.name}: VLA (ld sp) without a VLA`);
        }
        const base = unbracket(a[1]);
        this.push_addr(base);
        c.mem(I64_LOAD, 3, 0); c.set(this.vla_tmp);
        if (this.insn_index && this.f.body[this.insn_index - 1].op === '.goto') this._emit_vla_goto();
        else this._emit_vla_back();
        return;
      }
      const base = unbracket(a[1]);
      this.push_addr(base);
      if (FLOAT_TYPES.includes(ty)) {
        if (ty === 'f32') { c.mem(F32_LOAD, 2, 0); c.op(F64_PROMOTE_F32); }
        else { c.mem(F64_LOAD, 3, 0); }
        this.set_f(a[0]);
      } else {
        const [bits] = INT_TYPES[ty];
        c.mem(LOADS[ty], log2(bits / 8), 0);
        c.set(this.ilocal(a[0]));
      }
      return;
    }
    if (op === 'st') {
      if (a[1] === 'sp') {
        if (this.vla_hs == null) {
          throw new WasmMatError(`${this.f.name}: VLA (st sp) without a VLA`);
        }
        const base = unbracket(a[0]);
        if (this.insn_index && this.f.body[this.insn_index - 1].op === 'vla') {
          this.push_addr(base);
          c.get(this.vla_vp);
        } else {
          this._emit_vla_save();
          this.push_addr(base);
          c.get(this.vla_tmp);
        }
        c.mem(I64_STORE, 3, 0);
        return;
      }
      const base = unbracket(a[0]);
      this.push_addr(base);
      if (FLOAT_TYPES.includes(ty)) {
        this.push_float(a[1]);
        if (ty === 'f32') { c.op(F32_DEMOTE_F64); c.mem(F32_STORE, 2, 0); }
        else { c.mem(F64_STORE, 3, 0); }
      } else {
        const [bits] = INT_TYPES[ty];
        this.push_int(a[1]);
        this.norm_int(ty);
        c.mem(STORES[bits], log2(bits / 8), 0);
      }
      return;
    }
    if (op === 'vlasize') {
      if (this.gen.die_idx != null) {
        // n <= 0 is UB (C11 6.7.6.2p5)
        this.push_int(a[1]);
        c.i64c(0); c.op(I64_LE_S); c.op(IF, VOID);
        this._die(1, a[1], '#0', ins);
        c.op(END);
        // n * size must fit into a signed 64-bit offset
        this.push_int(a[1]);
        this.push_int(a[2]);
        c.op(I64_MUL); c.i64c(63); c.op(I64_SHR_U); c.op(I64_EQZ); c.op(I32_EQZ); c.op(IF, VOID);
        this._die(2, a[1], a[2], ins);
        c.op(END);
      }
      this.push_int(a[1]);
      this.push_int(a[2]);
      c.op(I64_MUL); c.set(this.ilocal(a[0]));
      return;
    }
    if (op === 'vla') {
      this._emit_vla(ins);
      return;
    }
    if (op === 'addr') {
      const ref = a[1];
      if (ref.startsWith('L')) {
        c.get(this.fb); c.i64c(num(ref.slice(1))); c.op(I64_ADD);
      } else if (ref.startsWith('$')) {
        c.i64c(hex(ref.slice(1)));
      } else {
        throw new WasmMatError(`${this.f.name}: bad address operand ${repr(ref)}`);
      }
      c.set(this.ilocal(a[0]));
      return;
    }
    if (op === 'copy') {
      const n = num(a[2].slice(1));
      this.push_int(a[0]);
      c.op(I32_WRAP_I64);
      this.push_int(a[1]);
      c.op(I32_WRAP_I64); c.i32c(n); c.op(...FC_MEMORY_COPY);
      return;
    }
    if (op === 'claim') return;
    if (op === 'vastart') {
      // the hidden va pointer is the last wasm parameter
      c.get(this.nparams - 1); c.set(this.ilocal(a[0]));
      return;
    }
    if (op === 'arg') {
      const k = num(a[0].slice(1));
      if (ty.startsWith('b')) {
        this.push_int(a[1]);
        c.set(this.arg_i(k));
      } else if (FLOAT_TYPES.includes(ty)) {
        this.push_float(a[1]);
        if (ty === 'f32') {
          this.round_f32();
        }
        this.set_arg_f(k);
      } else {
        this.push_int(a[1], ty);
        c.set(this.arg_i(k));
      }
      return;
    }
    if (op === 'call') {
      this.emit_call(ins);
      return;
    }
    if (op === 'ret') {
      this.emit_epilogue();
      if (a.length) {
        if (FLOAT_TYPES.includes(ty)) {
          this.push_float(a[0]);
          if (ty === 'f32') {
            this.round_f32();
          }
        } else {
          this.push_int(a[0], ty || null);
        }
      }
      c.op(RETURN);
      return;
    }
    if (FLOAT_TYPES.includes(ty) && ['add', 'sub', 'mul', 'div'].includes(op)) {
      if (ty === 'f32') {
        this.push_float_typed(ty, a[1]);
        this.push_float_typed(ty, a[2]);
        c.op({ add: F32_ADD, sub: F32_SUB, mul: F32_MUL, div: F32_DIV }[op]); c.op(F64_PROMOTE_F32);
      } else {
        this.push_float(a[1]);
        this.push_float(a[2]);
        c.op({ add: F64_ADD, sub: F64_SUB, mul: F64_MUL, div: F64_DIV }[op]);
      }
      this.set_f(a[0]);
      return;
    }
    if (['add', 'sub', 'mul', 'and', 'or', 'xor', 'shl'].includes(op)) {
      const w = num(ty);
      if (op === 'shl') {
        this.push_int(a[1]);
        this.push_int(a[2]);
        c.i64c(w - 1); c.op(I64_AND); c.op(I64_SHL);
      } else {
        this.push_int(a[1]);
        this.push_int(a[2]);
        c.op({ add: I64_ADD, sub: I64_SUB, mul: I64_MUL, and: I64_AND, or: I64_OR, xor: I64_XOR }[op]);
      }
      c.set(this.ilocal(a[0]));
      return;
    }
    if (op === 'sar' || op === 'shr') {
      const w = num(ty);
      const t = (op === 'sar' ? 'i' : 'u') + w;
      this.push_int(a[1], t);
      this.push_int(a[2]);
      c.i64c(w - 1); c.op(I64_AND); c.op(op === 'sar' ? I64_SHR_S : I64_SHR_U);
      this.norm_int(t);
      c.set(this.ilocal(a[0]));
      return;
    }
    if (['div', 'udiv', 'mod', 'umod'].includes(op)) {
      const w = num(ty);
      const signed = op === 'div' || op === 'mod';
      const t = (signed ? 'i' : 'u') + w;
      if (signed && w === 64) {
        const t0 = this.tmp_i64(0), t1 = this.tmp_i64(1);
        this.push_int(a[1], t);
        c.set(t0);
        this.push_int(a[2], t);
        c.set(t1); c.get(t1); c.i64c(-1); c.op(I64_EQ); c.op(IF, I64);
        if (op === 'div') { c.i64c(0); c.get(t0); c.op(I64_SUB); }
        else { c.i64c(0); }
        c.op(ELSE); c.get(t0); c.get(t1); c.op(op === 'div' ? I64_DIV_S : I64_REM_S); c.op(END);
      } else {
        this.push_int(a[1], t);
        this.push_int(a[2], t);
        c.op({ div: I64_DIV_S, udiv: I64_DIV_U, mod: I64_REM_S, umod: I64_REM_U }[op]);
        if (!signed) {
          this.norm_int(t);
        }
      }
      c.set(this.ilocal(a[0]));
      return;
    }
    if (['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'ult', 'ule', 'ugt', 'uge'].includes(op)) {
      if (FLOAT_TYPES.includes(ty)) {
        if (ty === 'f32') {
          this.push_float(a[1]);
          c.op(F32_DEMOTE_F64);
          this.push_float(a[2]);
          c.op(F32_DEMOTE_F64); c.op(CMP_F32[op]);
        } else {
          this.push_float(a[1]);
          this.push_float(a[2]);
          c.op(CMP_F64[op]);
        }
      } else {
        const t = (op.startsWith('u') ? 'u' : 'i') + ty;
        this.push_int(a[1], t);
        this.push_int(a[2], t);
        c.op(CMP_I64[op]);
      }
      c.op(I64_EXTEND_I32_U); c.set(this.ilocal(a[0]));
      return;
    }
    if (op === 'neg') {
      this.push_float(a[1]);
      c.op(F64_NEG);
      this.set_f(a[0]);
      return;
    }
    if (op === 'cvt' || op === 'cvtsat') {
      this.emit_cvt(ins);
      return;
    }
    throw new WasmMatError(`${this.f.name}: unknown IR at 0x${ins.addr.toString(16)}: ${ins.text}`);
  }

  push_addr(base) {
    const c = this.c;
    if (base.startsWith('L')) {
      this.push_frame_addr(num(base.slice(1)));
    } else if (base.startsWith('$')) {
      c.i32c(hex(base.slice(1)));
    } else if (base.startsWith('#')) {
      c.i32c(num(base.slice(1)));
    } else if (base.startsWith('r')) {
      c.get(this.ilocal(base)); c.op(I32_WRAP_I64);
    } else {
      throw new WasmMatError(`${this.f.name}: bad memory operand ${repr(base)}`);
    }
  }

  emit_cvt(ins) {
    const op = ins.op, ty = ins.ty, a = ins.args;
    const [s, d] = ty.split('.');
    const c = this.c;
    if (FLOAT_TYPES.includes(s) && FLOAT_TYPES.includes(d)) {
      this.push_float(a[1]);
      if (d === 'f32') {
        this.round_f32();
      }
      this.set_f(a[0]);
      return;
    }
    if (FLOAT_TYPES.includes(s)) {
      this.emit_f2i(op, s, d, a[1], a[0]);
      return;
    }
    if (!FLOAT_TYPES.includes(d)) {
      // int -> int: pymat normalizes to the source type, then to the target
      this.push_int(a[1], s);
      this.norm_int(d);
      c.set(this.ilocal(a[0]));
      return;
    }
    // int -> float
    this.push_int(a[1], s);
    if (d === 'f64') {
      c.op(s === 'u64' ? F64_CONVERT_I64_U : F64_CONVERT_I64_S);
    } else {
      c.op(s === 'u64' ? F32_CONVERT_I64_U : F32_CONVERT_I64_S); c.op(F64_PROMOTE_F32);
    }
    this.set_f(a[0]);
  }

  emit_f2i(op, s, d, src, dst) {
    const c = this.c;
    this.push_float(src);
    if (s === 'f32') {
      c.op(F32_DEMOTE_F64); c.op(F64_PROMOTE_F32);
    }
    const x = this.tmp_f64();
    c.set(x);
    const [bits, signed] = INT_TYPES[d];
    const lo = signed ? -(2 ** (bits - 1)) : 0;
    const hi = (signed ? 2 ** (bits - 1) : 2 ** bits) - 1;     // both only for bits < 64
    if (op === 'cvtsat') {
      if (bits === 64) {
        c.get(x); c.op(...(signed ? FC_TRUNC_SAT_F64_S : FC_TRUNC_SAT_F64_U));
      } else {
        c.get(x); c.f64c(hi); c.op(F64_GT); c.op(IF, I64); c.i64c(hi); c.op(ELSE); c.get(x); c.f64c(lo);
        c.op(F64_LT); c.op(IF, I64); c.i64c(lo); c.op(ELSE); c.get(x); c.get(x); c.op(F64_NE); c.op(IF, I64);
        c.i64c(0); c.op(ELSE); c.get(x); c.op(I64_TRUNC_F64_S);
        this.norm_int(d);
        c.op(END); c.op(END); c.op(END);
      }
    } else {
      if (bits === 64) {
        // wasm traps exactly where pymat's open bounds trap: trunc(x) out of range
        c.get(x); c.op(signed ? I64_TRUNC_F64_S : I64_TRUNC_F64_U);
      } else {
        c.get(x); c.f64c(lo - 1); c.op(F64_GT); c.get(x); c.f64c(hi + 1); c.op(F64_LT); c.op(I32_AND);
        c.op(IF, I64); c.get(x); c.op(I64_TRUNC_F64_S);
        this.norm_int(d);
        c.op(ELSE); c.op(UNREACHABLE); c.op(END);
      }
    }
    c.set(this.ilocal(dst));
  }

  emit_call(ins) {
    const c = this.c, { ty, args: [dst, tgt] } = ins;
    const args = this.call_args_map.get(this.insn_index), keys = sortedKeys(args);
    const is_void = ty === 'void' || ty === '';
    const store = () => {
      if (FLOAT_TYPES.includes(ty)) this.set_f(dst);
      else { this.norm_int(ty); c.set(this.ilocal(dst)); }
    };
    let res_ir;
    if (tgt.startsWith('$')) {
      const addr = hex(tgt.slice(1));
      if (this.sj_map.has(this.insn_index)) { this.emit_setjmp(this.sj_map.get(this.insn_index)); return; }
      if (this.gen.is_alloca(ins)) {
        this._emit_alloca(ins);
        if (is_void) c.op(DROP);
        else { this.norm_int(ty); c.set(this.ilocal(dst)); }
        return;
      }
      const callee_fi = this.gen.fi_by_addr.get(addr);
      if (!callee_fi) {
        // a function of the host: a wasm import with the call site's signature
        const imp = this.gen.import_of.get(import_key(addr, args, keys, ty));
        if (!imp) throw new WasmMatError(`${this.f.name}: call to 0x${addr.toString(16)} has no import`);
        for (const k of keys) this.push_arg_local(args.get(k).ty, k);
        c.op(CALL); c.u(imp.idx);
        if (!is_void) store();
        return;
      }
      const callee = callee_fi.f, nfixed = callee.params.length;
      for (let k = 0; k < nfixed; k++) {
        if (!args.has(k)) throw new WasmMatError(`${this.f.name}: call to ${callee.name} without arg #${k}`);
        this.push_arg_local(callee.params[k][1], k);
      }
      if (callee.vararg) {
        const { off, slots, sentinel } = this.va_blocks.get(this.insn_index);
        for (const k of keys) {
          if (k < nfixed) continue;
          const aty = args.get(k).ty;
          this.push_frame_addr(off + slots.get(k));
          if (FLOAT_TYPES.includes(aty)) {
            this.get_arg_f(k);
            if (aty === 'f32') this.round_f32();
            c.mem(F64_STORE, 3, 0);
          } else if (aty.startsWith('b')) {
            c.get(this.arg_i(k)); c.op(I32_WRAP_I64); c.i32c(num(aty.slice(1))); c.op(...FC_MEMORY_COPY);
          } else {
            c.get(this.arg_i(k)); c.mem(I64_STORE, 3, 0);
          }
        }
        // zero sentinel after the last vararg: scanf knows where the argument list ends
        this.push_frame_addr(off + sentinel);
        c.i64c(0); c.mem(I64_STORE, 3, 0);
        this.push_frame_ptr(off);
      }
      c.op(CALL); c.u(callee_fi.idx);
      res_ir = callee_fi.result_ir;
    } else {
      const params = keys.map((k) => valtype(args.get(k).ty)), results = restype(ty);
      const idx = this.gen.thunk_map.get(sig_key(params, results));
      if (idx === undefined) throw new WasmMatError(`${this.f.name}: no indirect call thunk for ${params} -> ${results}`);
      this.push_int(tgt);
      for (const k of keys) this.push_arg_local(args.get(k).ty, k);
      c.op(CALL); c.u(idx);
      res_ir = ty;
    }
    const nothing = res_ir === null || res_ir === 'void';
    if (is_void) {
      if (!nothing) c.op(DROP);
      return;
    }
    if (nothing)
      throw new WasmMatError(`${this.f.name}: call at 0x${ins.addr.toString(16)} returns ${ty} but the callee returns nothing`);
    store();
  }

  write_locals(out) {
    const runs = [];
    for (const vt of this.local_types) {
      if (runs.length && runs.at(-1)[1] === vt) runs.at(-1)[0]++;
      else runs.push([1, vt]);
    }
    out.u(runs.length);
    for (const [cnt, vt] of runs) { out.u(cnt); out.op(vt); }
  }
}

// The `arg` instructions of every `call` of a function: call -> (k -> instruction)
function scan_args(f) {
  const out = new Map();
  let cur = new Map();
  for (const [i, ins] of f.body.entries()) {
    if (ins.op === 'arg') cur.set(num(ins.args[0].slice(1)), ins);
    else if (ins.op === 'call') { out.set(i, cur); cur = new Map(); }
  }
  return out;
}

// json.dumps(v, sort_keys=True): ", " and ": ", ASCII only, keys by code point
function json(v) {
  if (typeof v === 'string')
    return JSON.stringify(v).replace(/[\x7f-\uffff]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  if (Array.isArray(v)) return '[' + v.map(json).join(', ') + ']';
  if (v === null || typeof v !== 'object') return String(v);
  const code = (s) => Array.from(s, (ch) => ch.codePointAt(0).toString(16).padStart(6, '0')).join('');
  const keys = Object.keys(v);
  if (keys.some((k) => /[\ud800-\udfff]/.test(k))) keys.sort((a, b) => (code(a) < code(b) ? -1 : 1));
  else keys.sort();
  return '{' + keys.map((k) => json(k) + ': ' + json(v[k])).join(', ') + '}';
}

// ---------------------------------------------------------------- the module

class WasmGen {
  constructor(elf_bytes, opts) {
    this.elf_bytes = elf_bytes;
    this.stack_size = opts.stackSize === undefined ? STACK_SIZE : opts.stackSize;
    this.copy_stack = !!opts.copyStack;
    this.yield_loops = opts.yieldLoops || 0;
    this.elf = read_elf(elf_bytes);
    this.funcs = [];
    for (const s of this.elf.sections) {
      if (s.flags & SHF_EXECINSTR && s.type === 1)
        for (const f of parse_ir(this.contents(s), s.addr)) this.funcs.push(f);
    }
    // the same names as pymat gives them
    const seen = new Set();
    for (const f of this.funcs) {
      let n = /^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(f.name) ? f.name : 'f';
      if (seen.has(n) || n.startsWith('_') || NAMES_BAD.has(n) || /^[vp]\p{Nd}+$/u.test(n)) n = `${n}__${f.addr.toString(16)}`;
      seen.add(n);
      f.pyname = n;
    }
    this.by_addr = new Map(this.funcs.map((f) => [f.addr, f]));
    // names of the C functions that the host gives
    this.cabi = new Map();
    for (const sec of this.elf.sections) {
      if (sec.name !== '.pycabi') continue;
      const raw = this.contents(sec);
      for (let pos = 0, end; pos < raw.length; pos = end + 1) {
        end = raw.indexOf(0, pos);
        if (end < 0) end = raw.length;
        if (end > pos) this.cabi.set(sec.addr + pos, utf8.decode(raw.subarray(pos, end)));
      }
    }
    this.cabi_by_name = new Map([...this.cabi].map(([addr, nm]) => [nm, addr]));
    this.needs_vla = this.some((ins) => ins.op === 'vla' || ins.op === 'vlasize'
      || (ins.op === 'ld' && ins.args[0] === 'sp') || (ins.op === 'st' && ins.args[1] === 'sp'));
    this.has_alloca = this.some((ins) => this.is_alloca(ins));
    this.has_indirect = this.some((ins) => ins.op === 'call' && !ins.args[1].startsWith('$'));
    this.has_alloc = false;
    this.malloc_idx = this.free_idx = this.malloc_imp_idx = this.free_imp_idx = null;
    this.die_idx = this.yield_loop_idx = null;
    this.no_yield = new Set();
    this.where_ids = new Map();
    this.types = [];
    this.type_map = new Map();
    this.fis = [];
    this.imports = [];
    this.import_of = new Map();
    this.thunk_map = new Map();
    this.entry = this.by_addr.get(this.elf.entry) || null;
    // setjmp / longjmp: the sites and the two imports the mechanism needs
    this.sj_sites = [];
    this.sj_by_func = new Map();
    this.has_sj = false;
    this.sj_enter_idx = this.sj_leave_idx = this.fidx_unknown_idx = null;
    this.fidx_call_idx = new Map();
    this.find_setjmp();
  }

  contents(s) { return this.elf_bytes.subarray(s.off, s.off + s.size); }
  some(test) { return this.funcs.some((f) => f.body.some(test)); }
  is_alloca(ins) {
    return ins.op === 'call' && ins.args[1].startsWith('$') && this.cabi.get(hex(ins.args[1].slice(1))) === 'alloca';
  }

  // Direct calls of setjmp, and whether any longjmp is called directly at all.
  find_setjmp() {
    for (const f of this.funcs) {
      for (const [i, ins] of f.body.entries()) {
        if (ins.op !== 'call' || !ins.args[1].startsWith('$')) continue;
        const addr = hex(ins.args[1].slice(1));
        if (this.by_addr.has(addr)) continue;
        const nm = this.cabi.get(addr);
        if (SETJMP_NAMES.includes(nm)) {
          const site = { id: this.sj_sites.length, f, insn: i, dst: ins.args[0], block: null };
          this.sj_sites.push(site);
          if (!this.sj_by_func.has(f.addr)) this.sj_by_func.set(f.addr, []);
          this.sj_by_func.get(f.addr).push(site);
          this.has_sj = true;
        } else if (LONGJMP_NAMES.includes(nm)) this.has_sj = true;
      }
    }
  }

  intern_type(params, results) {
    const key = sig_key(params, results);
    if (!this.type_map.has(key)) {
      this.type_map.set(key, this.types.length);
      this.types.push([params, results]);
    }
    return this.type_map.get(key);
  }

  // Index of the source position string for runtime diagnostics.
  where_id(f, ins) {
    const key = `${f.file || '?'}:${ins.line || '?'}`;
    if (!this.where_ids.has(key)) this.where_ids.set(key, this.where_ids.size);
    return this.where_ids.get(key);
  }

  build_data() {
    const chunks = [];
    let end = 0;
    for (const s of this.elf.sections) {
      if (!(s.flags & SHF_ALLOC) || s.flags & SHF_EXECINSTR || !s.addr || /^\.(interp|dyn|hash|gnu|rela)/.test(s.name)) continue;
      end = Math.max(end, s.addr + s.size);
      if (s.type === 1 && s.size) chunks.push([s.addr, this.contents(s)]);
    }
    return [chunks, end];
  }

  // cfunc: the name for the host; params, result: IR types, for the host to decode
  add_import(cfunc, params, result, wparams, wres) {
    const n = this.taken.get(cfunc) || 0;
    this.taken.set(cfunc, n + 1);
    const imp = { idx: this.imports.length, name: n ? `${cfunc}$${n}` : cfunc, cfunc, params, result,
      tidx: this.intern_type(wparams, wres) };
    this.imports.push(imp);
    return imp;
  }

  // Imports of the functions that the program calls directly.  Each distinct
  // (address, argument types, result type) of a call site gets its own import (the
  // second shape of a function gets the suffix `$1`), so the wasm type of the
  // import is exactly the call site's type.
  collect_imports() {
    this.taken = new Map();
    for (const f of this.funcs) {
      for (const [i, args] of scan_args(f)) {
        const ins = f.body[i], tgt = ins.args[1];
        if (!tgt.startsWith('$')) continue;
        const addr = hex(tgt.slice(1));
        if (this.by_addr.has(addr)) continue;
        const nm = this.cabi.get(addr);
        if (nm === undefined)
          throw new WasmMatError(`${f.name}: call to 0x${addr.toString(16)}, neither a function `
            + 'of the program nor a LibPy C function');
        if (SETJMP_NAMES.includes(nm) || nm === 'alloca') continue;     // compiled inline
        const keys = sortedKeys(args);
        if (keys.some((k, at) => k !== at))
          throw new WasmMatError(`${f.name}: call to LibPy C function ${nm} at `
            + `0x${ins.addr.toString(16)} has non-contiguous arguments [${keys.join(', ')}]`);
        const key = import_key(addr, args, keys, ins.ty);
        if (this.import_of.has(key)) continue;
        const argtypes = keys.map((k) => args.get(k).ty);
        this.import_of.set(key, this.add_import(nm, argtypes, ins.ty, argtypes.map(valtype), restype(ins.ty)));
      }
    }
    // malloc/free for VLA, alloca and large stack frames: the program's own when
    // it has them (wasm_libc), otherwise the host's, otherwise only the stack.
    const defined = new Set(this.funcs.map((f) => f.pyname));
    const need_alloc = this.needs_vla || this.has_alloca || (defined.has('malloc') && defined.has('free'));
    this.has_alloc = need_alloc && ['malloc', 'free'].every((nm) => defined.has(nm) || this.cabi_by_name.has(nm));
    if (this.has_alloc) {
      for (const [nm, result] of [['malloc', 'u64'], ['free', 'void']]) {
        if (defined.has(nm)) continue;
        const imp = this.imports.find((im) => im.cfunc === nm && im.params.join() === 'u64' && im.result === result)
          || this.add_import(nm, ['u64'], result, [I64], restype(result));
        if (nm === 'malloc') this.malloc_imp_idx = imp.idx;
        else this.free_imp_idx = imp.idx;
      }
    }
    if (this.has_sj) {
      this.sj_enter_idx = this.add_named('__sj_enter', 'sj_enter', [], 'i64', [], [I64]);
      this.sj_leave_idx = this.add_named('__sj_leave', 'sj_leave', ['i64'], 'void', [I64], []);
    }
    if (this.has_indirect && this.cabi.size) {
      // called for an address that is not a function of the program (a function of
      // the host taken as a pointer, or a bad pointer)
      this.fidx_unknown_idx = this.add_named('__fidx_unknown', '__fidx_unknown', ['i64'], 'i64', [I64], [I64]);
    }
    this.sigs = this.indirect_signatures();
    // a function of the host through a pointer: one import per indirect-call
    // signature, the host dispatches by the address in .pycabi
    for (const [n, { key, params, results }] of this.sigs.entries()) {
      this.fidx_call_idx.set(key, this.add_named(n ? `__fidx_call$${n}` : '__fidx_call', '__fidx_call',
        ['i64', ...params.map((t) => (t === F64 ? 'f64' : 'u64'))],
        !results.length ? 'void' : results[0] === F64 ? 'f64' : 'i64', [I64, ...params], results));
    }
    if (this.yield_loops > 0) {
      if (!this.copy_stack) throw new WasmMatError('--yield-loops requires --copy-stack');
      this.yield_loop_idx = this.add_named('__wasmgen_yield', '__wasmgen_yield', [], 'void', [], []);
    }
    if (this.needs_vla || this.has_alloca) {
      // diagnostics at run time: (kind, a, b, index into meta.where)
      this.die_idx = this.add_named('__wasmgen_die', '__wasmgen_die', ['i64', 'i64', 'i64', 'i64'], 'void',
        [I64, I64, I64, I64], []);
    }
  }

  add_named(name, cfunc, params, result, wparams, wres) {
    const idx = this.imports.length;
    this.imports.push({ idx, name, cfunc, params, result, tidx: this.intern_type(wparams, wres) });
    return idx;
  }

  // malloc, free and all that they call: their loops must not yield.  The code
  // generated for alloca, VLAs and frames in the heap calls malloc and free by
  // itself, not through a call of the IR, so it neither saves the frame before
  // them nor looks at __cs_suspend after them.  These loops are bounded by the
  // length of the free list.
  hidden_callees() {
    const seen = new Set();
    const work = this.has_alloc ? this.fis.filter((fi) => fi.idx === this.malloc_idx || fi.idx === this.free_idx) : [];
    while (work.length) {
      const fi = work.pop();
      if (seen.has(fi.idx)) continue;
      seen.add(fi.idx);
      for (const ins of fi.f.body) {
        if (ins.op !== 'call' || !ins.args[1].startsWith('$')) continue;
        const callee = this.fi_by_addr.get(hex(ins.args[1].slice(1)));
        if (callee) work.push(callee);
      }
    }
    return seen;
  }

  // Distinct wasm signatures of indirect calls (without the target address).
  indirect_signatures() {
    const sigs = new Map();
    if (!this.has_indirect) return [];
    for (const f of this.funcs) {
      for (const [i, args] of scan_args(f)) {
        const ins = f.body[i];
        if (ins.args[1].startsWith('$')) continue;
        const params = sortedKeys(args).map((k) => valtype(args.get(k).ty)), results = restype(ins.ty);
        const key = sig_key(params, results);
        if (!sigs.has(key)) sigs.set(key, { key, params, results });
      }
    }
    return [...sigs.values()];
  }

  build_thunk(sig) {
    // One dispatcher per indirect call signature: the first parameter is the
    // target address, the rest are the call's arguments.  It calls the matching
    // wasm function directly; a variadic one gets its va block in the stack.
    const { key, params, results } = sig;
    const c = new Code();
    for (const fi of this.fis) {
      if (fi.res_vt !== (results.length ? results[0] : null)) continue;
      c.get(0); c.i64c(fi.f.addr); c.op(I64_EQ); c.op(IF, VOID);
      if (!fi.f.vararg) {
        if (fi.wparams.join() === params.join()) {
          for (let k = 0; k < params.length; k++) {
            c.get(k + 1);
          }
          c.op(CALL); c.u(fi.idx); c.op(RETURN);
        }
      } else {
        const nfixed = fi.f.params.length;
        if (params.length >= nfixed && fi.wparams.slice(0, nfixed).join() === params.slice(0, nfixed).join()) {
          const extras = params.slice(nfixed);
          const size = align16(Math.max(extras.length, 1) * 8);
          c.gget(G_SP); c.i64c(size); c.op(I64_SUB); c.gset(G_SP);
          for (const [k, vt] of extras.entries()) {
            c.gget(G_SP); c.i64c(k * 8); c.op(I64_ADD); c.op(I32_WRAP_I64); c.get(1 + nfixed + k);
            c.mem(vt === F64 ? F64_STORE : I64_STORE, 3, 0);
          }
          for (let k = 0; k < nfixed; k++) {
            c.get(1 + k);
          }
          c.gget(G_SP); c.op(CALL); c.u(fi.idx); c.gget(G_SP); c.i64c(size); c.op(I64_ADD); c.gset(G_SP);
          c.op(RETURN);
        }
      }
      c.op(END);
    }
    if (this.fidx_call_idx.has(key)) {
      for (let k = 0; k < params.length + 1; k++) {
        c.get(k);
      }
      c.op(CALL); c.u(this.fidx_call_idx.get(key)); c.op(RETURN);
    }
    if (this.fidx_unknown_idx != null) {
      c.get(0); c.op(CALL); c.u(this.fidx_unknown_idx);
      if (results[0] !== I64) c.op(DROP);
      if (results[0] === F64) c.f64c(0);
      c.op(RETURN);
    } else {
      c.op(UNREACHABLE);
    }
    c.op(END);
    return c;
  }

  build_start(entry_fi, exit_hook) {
    const c = new Code();
    if (!entry_fi) c.i32c(1);
    else {
      for (const vt of entry_fi.wparams) { if (vt === F64) c.f64c(0); else c.i64c(0); }
      c.op(CALL); c.u(entry_fi.idx);
      if (entry_fi.res_vt === I64) { c.op(I32_WRAP_I64); c.i32c(0xFF); c.op(I32_AND); }
      else {
        if (entry_fi.res_vt === F64) c.op(DROP);
        c.i32c(0);
      }
    }
    // a program with the C library flushes its stdio before returning
    if (exit_hook) { c.op(CALL); c.u(exit_hook.idx); }
    c.op(END);
    return c;
  }

  // __fidx: the address of a function -> its slot in the table
  build_fidx() {
    const c = new Code();
    for (const [slot, fi] of this.fis.entries()) {
      c.get(0); c.i64c(fi.f.addr); c.op(I64_EQ); c.op(IF, VOID); c.i32c(slot); c.op(RETURN); c.op(END);
    }
    if (this.fidx_unknown_idx != null) {
      c.get(0); c.op(CALL); c.u(this.fidx_unknown_idx); c.op(I32_WRAP_I64); c.op(RETURN);
    } else c.op(UNREACHABLE);
    c.op(END);
    return c;
  }

  build() {
    // imports first: they take the first function indices
    this.collect_imports();
    const nimports = this.imports.length;
    for (const [i, f] of this.funcs.entries()) {
      const result_ir = func_result(f);
      const wparams = f.params.map(([, ty]) => valtype(ty));
      if (f.vararg) wparams.push(I64);
      const res_vt = result_ir === null ? null : valtype(result_ir);
      this.fis.push({ f, idx: nimports + i, pyname: f.pyname, result_ir, wparams, res_vt,
        tidx: this.intern_type(wparams, res_vt === null ? [] : [res_vt]) });
    }
    this.fi_by_addr = new Map(this.fis.map((fi) => [fi.f.addr, fi]));
    if (this.has_alloc) {
      this.malloc_idx = this.malloc_imp_idx;
      this.free_idx = this.free_imp_idx;
      for (const fi of this.fis) {
        if (fi.f.name === 'malloc') this.malloc_idx = fi.idx;
        else if (fi.f.name === 'free') this.free_idx = fi.idx;
      }
    }
    if (this.yield_loop_idx != null) this.no_yield = this.hidden_callees();
    const nfuncs = this.funcs.length;
    const fidx_tidx = this.has_indirect ? this.intern_type([I64], [I32]) : null;
    let start_idx = nimports + nfuncs + (this.has_indirect ? 1 : 0);
    let entry_fi = null, exit_hook = null;
    for (const fi of this.fis) {
      if (fi.f === this.entry) entry_fi = fi;
      else if (fi.f.name === '__wasmgen_atexit' && !fi.wparams.length && fi.res_vt === null) exit_hook = fi;
    }
    const start_tidx = this.intern_type([], [I32]);
    // indirect call dispatchers, one per call signature
    const thunks = this.sigs.map((sig, i) => {
      const tidx = this.intern_type([I64, ...sig.params], sig.results);
      this.thunk_map.set(sig.key, start_idx + i);
      return { tidx, code: this.build_thunk(sig) };
    });
    start_idx += thunks.length;
    const compiled = this.fis.map((fi) => {
      const fg = new FuncGen(this, fi);
      fg.compile();
      return fg;
    });
    // ---- data and memory
    const [chunks, data_end] = this.build_data();
    const stack_limit = Math.ceil(data_end / PAGE) * PAGE;
    const stack_top = stack_limit + this.stack_size;
    let pages = Math.ceil(stack_top / PAGE), cs_base = null;
    if (this.copy_stack) {
      cs_base = align16(stack_top);
      pages = Math.ceil((cs_base + CS_SIZE) / PAGE);
    }
    // ---- metadata
    const functions = Object.create(null);
    for (const fi of this.fis) {
      functions[fi.pyname] = { addr: fi.f.addr, params: fi.f.params.map(([, ty]) => ty), result: fi.result_ir || 'void',
        vararg: fi.f.vararg, wasm_params: fi.wparams, wasm_result: fi.res_vt };
    }
    const meta = {
      generator: 'wasmmat', format: 1, entry: this.entry ? this.entry.pyname : null,
      memory_pages: pages, stack_top, stack_limit, data_end,
      imports: this.imports.map(({ name, cfunc, params, result }) => ({ name, cfunc, params, result })),
      pyvars: this.elf.sections.filter((s) => s.name === '.pyvars').map((s) => s.addr),
      functions
    };
    if (cs_base !== null) {
      meta.copy_stack = { base: cs_base, size: CS_SIZE,
        exports: { top: '__cs_top', cur: '__cs_cur', saved_top: '__cs_saved_top', suspend: '__cs_suspend',
          sp: '__cs_sp', sl: '__cs_sl', lj: '__cs_lj', ljv: '__cs_ljv', vla_seq: '__cs_vla_seq' } };
    }
    if (this.has_sj) {
      meta.setjmp = { env: '__lj_env', val: '__lj_val',
        sites: this.sj_sites.map((site) => ({ id: site.id, function: site.f.pyname, dst: site.dst })) };
    }
    if (this.fidx_unknown_idx != null) {
      meta.cabi = {};
      for (const [addr, nm] of this.cabi) meta.cabi['0x' + addr.toString(16)] = nm;
    }
    if (this.where_ids.size) meta.where = [...this.where_ids.keys()];
    if (exit_hook) meta.atexit = exit_hook.pyname;
    // ---- sections
    const out = new Code(1 << 16);
    out.op(0x00, 0x61, 0x73, 0x6D);
    out.op(0x01, 0x00, 0x00, 0x00);
    const section = (id, fill) => {
      const p = new Code(1 << 12);
      fill(p);
      out.op(id); out.u(p.n); out.raw(p.bytes());
    };
    section(1, (p) => {                                // type
      p.u(this.types.length);
      for (const [params, results] of this.types) {
        p.op(0x60);
        p.u(params.length); p.raw(params);
        p.u(results.length); p.raw(results);
      }
    });
    if (nimports) section(2, (p) => {                  // import
      p.u(nimports);
      for (const im of this.imports) { p.str('env'); p.str(im.name); p.op(0x00); p.u(im.tidx); }
    });
    section(3, (p) => {                                // function
      const ftypes = this.fis.map((fi) => fi.tidx);
      if (this.has_indirect) ftypes.push(fidx_tidx);
      ftypes.push(...thunks.map((t) => t.tidx), start_tidx);
      p.u(ftypes.length);
      for (const t of ftypes) p.u(t);
    });
    if (this.has_indirect) section(4, (p) => { p.u(1); p.op(FUNCREF, 0x00); p.u(nfuncs); });      // table
    section(5, (p) => { p.u(1); p.op(0x00); p.u(pages); });                                       // memory
    section(6, (p) => {                                // globals
      const inits = [stack_top, stack_limit];
      const upto = (n) => { while (inits.length <= n) inits.push(0); };
      if (this.has_sj) upto(G_LJV);
      if (this.needs_vla) upto(G_VLA_SEQ);
      if (cs_base !== null) {
        upto(G_CS_SUSP);
        inits[G_CS_TOP] = inits[G_CS_SAVED_TOP] = cs_base;
        if (this.yield_loops > 0) inits[G_LOOP_BUDGET] = this.yield_loops;
      }
      p.u(inits.length);
      for (const init of inits) { p.op(I64, 0x01); p.i64c(init); p.op(END); }
    });
    section(7, (p) => {                                // exports
      const exps = this.fis.map((fi) => [fi.pyname, 0x00, fi.idx]);
      exps.push(['_start', 0x00, start_idx], ['memory', 0x02, 0]);
      if (this.has_sj) exps.push(['__lj_env', 0x03, G_LJ], ['__lj_val', 0x03, G_LJV]);
      if (cs_base !== null) {
        exps.push(['__cs_top', 0x03, G_CS_TOP], ['__cs_cur', 0x03, G_CS_CUR],
          ['__cs_saved_top', 0x03, G_CS_SAVED_TOP], ['__cs_suspend', 0x03, G_CS_SUSP],
          // exported so that a forked child can copy the parent's wasm globals
          ['__cs_sp', 0x03, G_SP], ['__cs_sl', 0x03, G_SL], ['__cs_lj', 0x03, G_LJ], ['__cs_ljv', 0x03, G_LJV],
          ['__cs_vla_seq', 0x03, G_VLA_SEQ]);
      }
      p.u(exps.length);
      for (const [nm, kind, idx] of exps) { p.str(nm); p.op(kind); p.u(idx); }
    });
    if (this.has_indirect) section(9, (p) => {         // element
      p.u(1); p.u(0); p.i32c(0); p.op(END); p.u(nfuncs);
      for (let i = 0; i < nfuncs; i++) p.u(nimports + i);
    });
    section(10, (p) => {                               // code
      const helpers = thunks.map((t) => t.code);
      if (this.has_indirect) helpers.unshift(this.build_fidx());
      helpers.push(this.build_start(entry_fi, exit_hook));
      p.u(compiled.length + helpers.length);
      const decls = new Code();
      for (const fg of compiled) {
        decls.n = 0;
        fg.write_locals(decls);
        p.u(decls.n + fg.c.n); p.raw(decls.bytes()); p.raw(fg.c.bytes());
      }
      for (const c of helpers) { p.u(1 + c.n); p.u(0); p.raw(c.bytes()); }
    });
    if (chunks.length) section(11, (p) => {            // data
      p.u(chunks.length);
      for (const [addr, data] of chunks) { p.u(0); p.i32c(addr); p.op(END); p.u(data.length); p.raw(data); }
    });
    section(0, (p) => { p.str('wasmgen'); p.raw(new TextEncoder().encode(json(meta))); });
    return { wasm: out.b.slice(0, out.n), meta };
  }
}

// opts: { stackSize: bytes of the C stack, copyStack, yieldLoops: 0 or the number of turns }
function materialize(elf_bytes, opts) {
  return new WasmGen(elf_bytes, opts || {}).build();
}

root.WasmMat = { materialize, WasmMatError };
if (typeof module === 'object' && module.exports) module.exports = root.WasmMat;
})(typeof globalThis !== 'undefined' ? globalThis : self);
