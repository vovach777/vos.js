// The machine: runs BusyBox sh on wasmcore.js inside a worker.
//
// page -> worker:  {type:'start', rows, cols, program, converter}, {type:'input', bytes}, {type:'resize', rows, cols}, {type:'ack', n}
// worker -> page:  {type:'ready'}, {type:'output', bytes}, {type:'exit', code}, {type:'fatal', message}
'use strict';

importScripts('memfs.js', 'host.js', '../core/wasmproc.js', '../core/wasmterm.js', '../core/wasmcore.js', 'vwpk.js', '../bin/applets.js',
  'wasmmat.js', 'wasmmat-wasm.js');

const HIGH_WATER = 256 * 1024;        // bytes the page has not drawn yet before the machine waits
const APPLETS = new Set(self.VOS_APPLETS);
const HOME = '/root';
const YIELD_LOOPS = 100000;           // as in tools/build.sh: how soon Ctrl-C stops a program that only counts

const io = {
  rows: 24, cols: 80, unacked: 0, chunks: [], size: 0, scheduled: false, waiting: null,
  write(bytes) {
    this.chunks.push(bytes);
    this.size += bytes.length;
    if (this.size >= 32768) this.flush();
    else if (!this.scheduled) { this.scheduled = true; Promise.resolve().then(() => this.flush()); }
  },
  flush() {
    this.scheduled = false;
    if (!this.size) return;
    const all = new Uint8Array(this.size);
    let at = 0;
    for (const c of this.chunks) { all.set(c, at); at += c.length; }
    this.chunks = [];
    this.size = 0;
    this.unacked += all.length;
    postMessage({ type: 'output', bytes: all }, [all.buffer]);
  },
  ack(n) {
    this.unacked -= n;
    if (this.waiting && this.unacked < HIGH_WATER) { const f = this.waiting; this.waiting = null; f(); }
  },
  ready() {
    this.flush();
    return this.unacked < HIGH_WATER ? null : new Promise((resolve) => { this.waiting = resolve; });
  }
};

async function load(name) {
  const r = await fetch(name.startsWith('../') ? name : '../bin/' + name);
  if (!r.ok) throw new Error(name + ': HTTP ' + r.status);
  return r;
}

// python3 lives in the repository vos-packages, beside this one: on GitHub Pages both are folders of one site.
const PYTHON = '../../vos-packages/python3/3.12.8-1/python3.vwpk';

async function loadPython(fs) {
  const files = await self.Vwpk.read(new Uint8Array(await (await load(PYTHON)).arrayBuffer()));
  for (const [name, b] of files) if (name.startsWith('files/')) put(fs, name.slice(5), b);
  return { name: 'python3', moduleBytes: files.get('code/python3.wasm') };
}

async function loadGz(name) {
  const r = new Response((await load(name)).body.pipeThrough(new DecompressionStream('gzip')));
  return new Uint8Array(await r.arrayBuffer());
}

function put(fs, p, b) {
  for (let i = p.indexOf('/', 1); i > 0; i = p.indexOf('/', i + 1))
    try { fs.mkdir(p.slice(0, i)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  fs.writeFile(p, b, 0o644);
}

// A tar (ustar, files only) into the file system
function untar(fs, tar) {
  const str = (at, n) => { const b = tar.subarray(at, at + n), z = b.indexOf(0); return new TextDecoder().decode(z < 0 ? b : b.subarray(0, z)); };
  for (let at = 0; tar[at]; ) {
    const size = parseInt(str(at + 124, 12), 8), p = '/' + str(at, 100);
    put(fs, p, tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

function makeFs(busybox, tccLib) {
  const fs = new self.VosMemFs.MemFs();
  for (const d of ['/bin', '/dev', '/etc', HOME, '/tmp']) fs.mkdir(d);
  fs.chmod('/tmp', 0o1777);
  for (const d of ['null', 'zero', 'tty', 'urandom']) fs.mkdev('/dev/' + d, d);
  fs.symlink('urandom', '/dev/random');
  fs.writeFile('/bin/busybox', busybox, 0o755, true);
  for (const a of APPLETS) fs.symlink('busybox', '/bin/' + a);
  untar(fs, tccLib);
  fs.writeFile('/bin/tcc', 'tcc.wasm is fetched on the first run.\n', 0o755);
  fs.writeFile('/bin/python3', 'python3 is fetched on the first run.\n', 0o755);
  fs.symlink('python3', '/bin/python');
  fs.writeFile('/etc/passwd', 'root:x:0:0:root:' + HOME + ':/bin/sh\n');
  fs.writeFile('/etc/group', 'root:x:0:\n');
  fs.writeFile(HOME + '/readme.txt',
    'BusyBox sh, compiled by tinycc into WebAssembly, runs in this page.\n' +
    'Files live in memory and are gone when the page is closed.\n\n' +
    'Try:  ls /bin | wc -l      (echo b; echo a) | sort      vi readme.txt\n' +
    '      tcc hello.c -o hello && ./hello      python3 -c "print(6*7)"\n');
  fs.writeFile(HOME + '/hello.c',
    '#include <stdio.h>\n\nint main(void) {\n    printf("Hello from tcc in the browser\\n");\n    return 0;\n}\n');
  return fs;
}

// Two converters from the ELF of tcc to wasm: 'wasm' is written in C and built by
// clang, and it optimizes the program (-O1); 'js' is src/wasmmat.js.
const OPTS = { copyStack: true, yieldLoops: YIELD_LOOPS };
const OPTS_O1 = Object.assign({ optimize: true }, OPTS);
let inWasm = null;                    // a promise of the converter in wasm, from the first run on
const converters = {
  js: (elf) => self.WasmMat.materialize(elf, OPTS).wasm,
  wasm: (elf) => {
    if (!inWasm) {
      inWasm = load('wasmmat.wasm').then((r) => r.arrayBuffer()).then((b) => WebAssembly.compile(b)).then((m) => self.WasmMatWasm.create(m));
      inWasm.catch(() => { inWasm = null; });
    }
    return inWasm.then((f) => f(elf, OPTS_O1));
  }
};

let busybox = null, tcc = null, python = null, fs = null, core = null;

async function start(msg) {
  io.rows = msg.rows;
  io.cols = msg.cols;
  if (!busybox) {
    const [bb, tar] = await Promise.all([msg.program ? fetch(msg.program) : load('busybox.wasm'), loadGz('tcc-lib.tar.gz')]);
    busybox = new Uint8Array(await bb.arrayBuffer());
    fs = makeFs(busybox, tar);
  }
  const program = { name: 'busybox', moduleBytes: busybox };
  const programs = (name) => {
    if (APPLETS.has(name)) return program;
    const failed = (e) => { io.write(new TextEncoder().encode(e.message + '\r\n')); return null; };
    if (name === 'tcc') {
      return tcc || load('tcc.wasm').then((r) => r.arrayBuffer())
        .then((b) => (tcc = { name: 'tcc', moduleBytes: new Uint8Array(b) })).catch(failed);
    }
    if (name === 'python3' || name === 'python') {
      return python || loadPython(fs).then((p) => (python = p)).catch(failed);
    }
    return null;
  };
  const host = self.VosHost.createHost(fs, io, programs, converters[msg.converter] || converters.wasm);
  core = self.WasmGenCore.create(host, {
    rootBytes: busybox, rootName: 'busybox.wasm', argv: ['sh', '-i'],
    env: { PATH: '/bin', HOME, PWD: HOME, USER: 'root', SHELL: '/bin/sh', TERM: 'xterm-256color', PS1: '\\w \\$ ' },
    cwd: HOME, umask: 0o022, pid: 1, ppid: 0
  });
  postMessage({ type: 'ready' });
  const code = await core.run();
  core = null;
  io.flush();
  postMessage({ type: 'exit', code });
}

self.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'start':
      start(m).catch((err) => {
        core = null;
        io.flush();
        postMessage({ type: 'fatal', message: String((err && err.message) || err), stack: String((err && err.stack) || '') });
      });
      break;
    case 'input': if (core) core.feedTerminal(m.bytes); break;
    case 'resize':
      io.rows = m.rows;
      io.cols = m.cols;
      if (core) core.resizeTerminal(m.cols, m.rows);
      break;
    case 'ack': io.ack(m.n); break;
  }
};
