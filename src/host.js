// The browser side of wasmcore.js: the object `H` of docs/WASMGEN.md 2.11 in
// vovach777/tinycc (branch wasm) over MemFs and a terminal that lives in the page.
(function (root) {
  'use strict';
  const { fail } = root.VosMemFs;
  const S_IFCHR = 0o020000;

  // io: { write(bytes), ready() -> Promise|null, rows, cols }
  //   ready() is the brake: while the page is behind with drawing, it returns a
  //   promise and the scheduler waits for it instead of making more output.
  // programs(name) -> { name, moduleBytes } | null, or a promise of it
  // materialize(elf) -> the bytes of a wasm module, or a promise of them
  function createHost(fs, io, programs, materialize) {
    const files = new Map();          // host descriptor -> open file | 'tty'
    let nextFd = 3;                   // 0, 1 and 2 are the terminal
    const file = (fd) => files.get(fd) || fail('EBADF');
    const isTty = (fd) => fd <= 2 || files.get(fd) === 'tty';

    // A turn of the event loop.  A message to oneself is quick (setTimeout is
    // held back to 4 ms), but nothing says that messages from the page come in
    // between: node, for one, empties one port first.  So ten times a second the
    // turn is a real timer, and a key press waits for 100 ms at most.
    const chan = new MessageChannel();
    const turns = [];
    let lastTimer = 0;
    chan.port1.onmessage = () => { const f = turns.shift(); if (f) f(); };
    const turn = () => new Promise((resolve) => {
      const t = performance.now();
      if (t - lastTimer > 100) { lastTimer = t; setTimeout(resolve, 0); }
      else { turns.push(resolve); chan.port2.postMessage(0); }
    });

    const ttyStat = () => {
      const t = Date.now();
      return { dev: 1, ino: 0, mode: S_IFCHR | 0o620, nlink: 1, uid: 0, gid: 0, rdev: 0x500, size: 0,
        blksize: 4096, blocks: 0, atimeMs: t, mtimeMs: t, ctimeMs: t, isFile: () => false, isDirectory: () => false,
        isSymbolicLink: () => false, isCharacterDevice: () => true };
    };
    const onFile = (fd) => { const f = file(fd); return f === 'tty' ? fail('EINVAL') : f; };
    // An executable of tcc is an ELF with IR inside: it becomes wasm on the first
    // run and stays so until the file changes.
    const built = new WeakMap();      // inode -> { version, wasm }
    function materializeElf(p) {
      const n = fs.lookup(p);
      if (!n.isFile() || n.size < 20 || n.buf[0] !== 0x7F || n.buf[1] !== 0x45 || n.buf[2] !== 0x4C || n.buf[3] !== 0x46) return null;
      let b = built.get(n);
      if (!b || b.version !== n.version) {
        const now = b = { version: n.version, wasm: materialize(n.buf.slice(0, n.size)) };
        built.set(n, now);
        // the core wants the same array every time, and a failure is not kept
        if (typeof now.wasm.then === 'function') now.wasm = now.wasm.then((w) => (now.wasm = w),
          (e) => { if (built.get(n) === now) built.delete(n); throw e; });
      }
      return b.wasm;
    }
    const noSystem = () => ({ status: 127, signal: null, signalNumber: 0, signals: [],
      stdout: new Uint8Array(0), stderr: new Uint8Array(0) });

    return {
      // files
      open(p, flags, mode) {
        const f = fs.open(p, flags, mode);
        const fd = nextFd++;
        files.set(fd, f.node.dev === 'tty' ? 'tty' : f);
        return fd;
      },
      close(fd) { if (fd > 2 && !files.delete(fd)) fail('EBADF'); return 0; },
      read(fd, buf, off, len, pos) { return fs.read(onFile(fd), buf, off, len, pos); },
      write(fd, buf, off, len, pos) {
        if (isTty(fd)) { io.write(buf.slice(off, off + len)); return len; }
        return fs.write(file(fd), buf, off, len, pos);
      },
      fstat(fd) { return isTty(fd) ? ttyStat() : file(fd).node.stat(); },
      stat: (p) => fs.stat(p),
      lstat: (p) => fs.lstat(p),
      access: (p, mode) => fs.access(p, mode),
      unlink: (p) => fs.unlink(p),
      rename: (a, b) => fs.rename(a, b),
      mkdir: (p, mode) => fs.mkdir(p, mode),
      rmdir: (p) => fs.rmdir(p),
      chmod: (p, mode) => fs.chmod(p, mode),
      fsync: () => 0,
      fdatasync: () => 0,
      ftruncate: (fd, n) => fs.ftruncate(onFile(fd), n),
      fchmod: (fd, mode) => { if (!isTty(fd)) fs.chmodNode(file(fd).node, mode); },
      fchown: () => 0,
      utimes: (p, at, mt) => fs.utimes(p, at, mt),
      realpath: (p) => fs.realpath(p),
      readlink: (p) => fs.readlink(p),
      symlink: (target, p) => fs.symlink(target instanceof Uint8Array ? new TextDecoder().decode(target) : target, p),
      link: (a, b) => fs.link(a, b),
      readdir: (p) => fs.readdir(p),
      readFile: (p) => fs.readFile(p),
      readHead: (p, n) => fs.readFile(p).subarray(0, n),

      // terminal
      isatty: isTty,
      ttySize: () => ({ rows: io.rows, cols: io.cols }),
      writeTerminal: (fd, bytes) => { io.write(bytes); return bytes.length; },
      writeStderr: (bytes) => { io.write(bytes); return bytes.length; },

      // time
      now: () => Date.now(),
      hrtimeNs: () => BigInt(Math.round(performance.now() * 1000)) * 1000n,
      yield: () => io.ready() || turn(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
      // no sleepSync: every module here has a copyable stack and sleeps in the scheduler

      // process
      // root: the only user that the BusyBox port knows (getpwuid in programs/busybox/port/port.c)
      getuid: () => 0,
      geteuid: () => 0,
      getgid: () => 0,
      userInfo: () => ({ username: 'root', uid: 0, gid: 0, homedir: '/root', shell: '/bin/sh' }),
      umask: () => 0o022,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      memoryUsageRss: () => 0,
      strerror: (code) => 'Unknown error ' + code,
      findProgram: programs,
      materializeElf,
      spawn: noSystem,
      runSystem: noSystem,

      openFiles: () => files.size,     // for the tests: descriptors must not leak
      dispose: () => chan.port1.close()
    };
  }

  root.VosHost = { createHost };
})(typeof globalThis !== 'undefined' ? globalThis : self);
