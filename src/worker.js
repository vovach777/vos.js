// The machine: runs BusyBox sh on wasmcore.js inside a worker.
//
// page -> worker:  {type:'start', rows, cols, program}, {type:'input', bytes}, {type:'resize', rows, cols}, {type:'ack', n}
// worker -> page:  {type:'ready'}, {type:'output', bytes}, {type:'exit', code}, {type:'fatal', message}
'use strict';

importScripts('memfs.js', 'host.js', '../core/wasmproc.js', '../core/wasmterm.js', '../core/wasmcore.js', '../bin/applets.js');

const HIGH_WATER = 256 * 1024;        // bytes the page has not drawn yet before the machine waits
const APPLETS = new Set(self.VOS_APPLETS);
const HOME = '/root';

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

function makeFs(busybox) {
  const fs = new self.VosMemFs.MemFs();
  for (const d of ['/bin', '/dev', '/etc', HOME, '/tmp']) fs.mkdir(d);
  fs.chmod('/tmp', 0o1777);
  for (const d of ['null', 'zero', 'tty']) fs.mkdev('/dev/' + d, d);
  fs.writeFile('/bin/busybox', busybox, 0o755, true);
  for (const a of APPLETS) fs.symlink('busybox', '/bin/' + a);
  fs.writeFile('/etc/passwd', 'root:x:0:0:root:' + HOME + ':/bin/sh\n');
  fs.writeFile('/etc/group', 'root:x:0:\n');
  fs.writeFile(HOME + '/readme.txt',
    'BusyBox sh, compiled by tinycc into WebAssembly, runs in this page.\n' +
    'Files live in memory and are gone when the page is closed.\n\n' +
    'Try:  ls /bin | wc -l      (echo b; echo a) | sort      vi readme.txt\n');
  return fs;
}

let busybox = null, fs = null, core = null;

async function start(msg) {
  io.rows = msg.rows;
  io.cols = msg.cols;
  if (!busybox) {
    const r = await fetch(msg.program || '../bin/busybox.wasm');
    if (!r.ok) throw new Error('busybox.wasm: HTTP ' + r.status);
    busybox = new Uint8Array(await r.arrayBuffer());
    fs = makeFs(busybox);
  }
  const program = { name: 'busybox', moduleBytes: busybox };
  const host = self.VosHost.createHost(fs, io, (name) => (APPLETS.has(name) ? program : null));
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
