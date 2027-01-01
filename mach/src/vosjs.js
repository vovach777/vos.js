// vosjs.js — a small operating system in JS on top of tinycc's wasm core.
// Pure JavaScript: the environment-dependent work is in the host object;
// files, time, processes and program lookup are implemented here.
(function (global) {
  'use strict';
  const VF = global.VosFS;
  if (!VF) throw new Error('vosjs.js needs vosfs.js');
  const {
    VosFS, readPackage, makeTar, parseTar, applyTarEntry, sha256,
    toBytes, utf8, str, concat, sameBytes, norm, dirname, basename, err,
    S_IFREG, S_IFDIR, S_IFLNK, S_IFCHR
  } = VF;

  const DEFAULT_ENV = { PATH: '/bin', HOME: '/home', USER: 'root', TERM: 'dumb', LANG: 'C' };
  const CODE = '.vos/code/', STATE = '.vos/state.json';

  const ERRNO_TEXT = {
    1: 'Operation not permitted', 2: 'No such file or directory', 3: 'No such process',
    4: 'Interrupted system call', 5: 'Input/output error', 6: 'No such device or address',
    7: 'Argument list too long', 8: 'Exec format error', 9: 'Bad file descriptor',
    10: 'No child processes', 11: 'Resource temporarily unavailable', 12: 'Cannot allocate memory',
    13: 'Permission denied', 14: 'Bad address', 16: 'Device or resource busy',
    17: 'File exists', 18: 'Invalid cross-device link', 19: 'No such device',
    20: 'Not a directory', 21: 'Is a directory', 22: 'Invalid argument',
    23: 'Too many open files in system', 24: 'Too many open files',
    27: 'File too large', 28: 'No space left on device', 30: 'Read-only file system',
    32: 'Broken pipe', 34: 'Numerical result out of range', 36: 'File name too long',
    38: 'Function not implemented', 39: 'Directory not empty', 95: 'Operation not supported'
  };
  function strerror(code) {
    code = Math.abs(Number(code) || 0);
    return ERRNO_TEXT[code] || ('Unknown error ' + code);
  }

  function cloneFs(src) {
    const fs = new VosFS();
    fs.entries = new Map();
    fs.ino = src.ino;
    fs.revision = src.revision || 0;
    const seen = new Map();
    for (const [p, e] of src.entries) {
      let ne = seen.get(e);
      if (!ne) {
        ne = Object.assign({}, e);
        if (e.data) { ne.data = e.data; ne._shared = true; }
        seen.set(e, ne);
      }
      fs.entries.set(p, ne);
    }
    return fs;
  }
  function isDirStat(st) { return !!(st && (typeof st.isDirectory === 'function' ? st.isDirectory() : ((st.mode & 0o170000) === S_IFDIR))); }
  function sleepPromise(ms) { return new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))); }
  function yieldPromise() {
    return new Promise((resolve) => {
      if (typeof MessageChannel !== 'undefined') {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => { try { ch.port1.close(); } catch (e) {} resolve(); };
        ch.port2.postMessage(0);
      } else if (typeof setImmediate === 'function') setImmediate(resolve);
      else setTimeout(resolve, 0);
    });
  }
  function nowNs() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
      return BigInt(Math.round(performance.now() * 1e6));
    return BigInt(Date.now()) * 1000000n;
  }
  function randBytes(n) {
    const b = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      // Web Crypto разрешает не больше 65536 байт за вызов getRandomValues;
      // большие запросы (os.urandom, /dev/urandom) заполняем порциями.
      for (let off = 0; off < n; off += 65536)
        crypto.getRandomValues(b.subarray(off, Math.min(off + 65536, n)));
    } else {
      for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
    }
    return b;
  }

  class Result {
    constructor(code, out, errBytes, seconds, timedOut) {
      this.code = Number(code) & 0xff;
      this.out = toBytes(out || new Uint8Array(0));
      this.err = toBytes(errBytes || new Uint8Array(0));
      this.seconds = seconds;
      this.timedOut = !!timedOut;
    }
    get text() { return str(this.out); }
    get errors() { return str(this.err); }
    toString() { return 'Result(code=' + this.code + ', out=' + JSON.stringify(this.text.slice(0, 80)) + ')'; }
  }

  // Build a system from package bytes.
  async function boot(packages, options) {
    options = options || {};
    try {
      if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Module !== 'function')
        throw new Error('WebAssembly is not available');
      new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    } catch (e) {
      const why = String((e && e.message) || e || '');
      throw new Error("CSP: WebAssembly is blocked; allow script-src 'wasm-unsafe-eval' " +
                      "(or 'unsafe-eval')" + (why ? ': ' + why : ''));
    }
    let list = packages || [];
    if (list instanceof Uint8Array || list instanceof ArrayBuffer) list = [list];
    if (!Array.isArray(list)) {
      if (typeof list === 'object') list = Object.values(list);
      else list = [];
    }
    const fs = new VosFS();
    const sys = {
      fs, packages: {}, programs: new Map(), programRegistry: new Map(),
      // Materialized ELF code is shared by every session of this system:
      // the same ELF bytes must not be materialized again in another session.
      codeCache: new Map(),
      materialize: options.materialize || null, options
    };
    for (const p of list) {
      const pkg = await readPackage(p);
      const info = pkg.info;
      const name = info.name || ('package' + Object.keys(sys.packages).length);
      sys.packages[name] = info;
      for (const [rel, data] of pkg.files) {
        const path = '/' + rel.replace(/^\/+/, '');
        fs.putDirect(path, data, 0o644);
      }
      for (const [prog, mod] of pkg.programs) {
        sys.programs.set(prog, mod.bytes);
        sys.programRegistry.set(prog, { name: prog, moduleBytes: mod.bytes });
        const p = '/bin/' + prog;
        if (fs.entries.has(p)) fs.entries.delete(p);
        fs.mkdirp('/bin');
        // Like vos.py, a program is visible as a small marker file, not the wasm bytes.
        const mark = utf8('\0program ' + String(prog).slice(0, 40) + '\n');
        const e = fs.putDirect(p, mark, 0o755);
        e.program = prog;
      }
      const links = info.links || {};
      for (const [newPath, oldPath] of Object.entries(links)) {
        const a = '/' + String(oldPath).replace(/^\/+/, '');
        const b = '/' + String(newPath).replace(/^\/+/, '');
        if (a === b || !fs.exists(a)) continue;
        if (fs.entries.has(b)) fs.entries.delete(b);
        fs.mkdirp(dirname(b));
        fs.link(a, b, false);
        const te = fs.entries.get(a);
        if (te && te.program && sys.programs.has(te.program))
          sys.programRegistry.set(basename(b), { name: te.program, applet: basename(b),
                                                  moduleBytes: sys.programs.get(te.program) });
      }
      if (pkg.programs.size && !fs.exists('/bin/busybox') && sys.programs.has('busybox')) {
        const e = fs.putDirect('/bin/busybox', utf8('\0program busybox\n'), 0o755);
        e.program = 'busybox';
      }
    }
    // /proc/self/exe points at the shell, like python vos
    if (fs.exists('/bin/busybox')) {
      if (!fs.entries.has('/proc/self/exe')) fs.link('/bin/busybox', '/proc/self/exe', false);
    }
    sys.baseSnapshot = fs.snapshot();
    sys.templateFs = cloneFs(fs);
    sys.session = function (sessionOptions) {
      // A caller may pass an existing filesystem to share files between two
      // sessions (for example a command session and a long-lived python3 cell
      // session). Without it every session gets its own copy, as before.
      const fsv = sessionOptions && sessionOptions.fs ? sessionOptions.fs : cloneFs(sys.templateFs);
      const s = new Session(sys, fsv, Object.assign({}, options, sessionOptions));
      sys.fs = s.fs;
      return s;
    };
    return sys;
  }

  class Session {
    constructor(system, fs, options) {
      this.system = system;
      this.fs = fs;
      this.options = options || {};
      this.cwd = '/home';
      this.env = Object.assign({}, DEFAULT_ENV);
      this.base = system.baseSnapshot;
      this.codeCache = new Map();
      this.host = this._makeHost();
      this.current = null;
      this._tail = Promise.resolve();
      this._lastResult = null;
      // Paths служебных файлов, которые не сохраняются в сессию.
      this.unsaved = [];
    }
    _isUnsaved(p) {
      for (const prefix of (this.unsaved || [])) {
        const q = String(prefix).replace(/\/+$/, '');
        if (p === q || p.startsWith(q + '/')) return true;
      }
      return false;
    }
    stateRevision() {
      this._syncCwd();
      const env = Object.keys(this.env).sort().map((k) => k + '=' + String(this.env[k])).join('\0');
      const codes = Array.from(this.codeCache.keys()).sort().join(',');
      return (this.fs.revision || 0) + '|' + this.cwd + '|' + env + '|' + codes;
    }
    withLock(fn) {
      return this._withLock(fn);
    }
    _withLock(fn) {
      const prev = this._tail;
      let release;
      const hold = new Promise((r) => { release = r; });
      this._tail = prev.catch(() => {}).then(() => hold);
      return prev.catch(() => {}).then(async () => {
        try { return await fn(); } finally { release(); }
      });
    }
    _shellModule() {
      if (this.system.programs.has('busybox')) return this.system.programs.get('busybox');
      for (const [n, b] of this.system.programs) if (n === 'sh' || n === 'ash') return b;
      throw err('ENOENT', 'no busybox package: cannot run sh');
    }
    _newIO(opts) {
      opts = opts || {};
      const stdin = opts.stdin === undefined || opts.stdin === null ? new Uint8Array(0) : toBytes(opts.stdin);
      return {
        stdin, stdinPos: 0, interactive: !!opts.interactive,
        stdout: [], stderr: [], onOutput: typeof opts.onOutput === 'function' ? opts.onOutput : null,
        hostExit: null, rows: opts.rows || 24, cols: opts.cols || 80,
        timedOut: false
      };
    }
    _emit(io, stream, bytes) {
      if (!bytes || !bytes.length) return;
      if (stream === 'stderr') io.stderr.push(bytes); else io.stdout.push(bytes);
      if (io.onOutput) return io.onOutput(bytes, stream);
    }
    _abort(signal) {
      const cur = this.current;
      if (!cur || !cur.core) return;
      try {
        const sched = cur.core.scheduler();
        if (sched) {
          for (const p of [...sched.procs.values()]) {
            try { sched.finish(p, 0, signal); } catch (e) {}
          }
        }
      } catch (e) {}
      // A shell blocked on terminal input is parked in the scheduler's idle
      // wait; finishing its processes alone does not wake that wait.
      try { if (typeof cur.core.endTerminal === 'function') cur.core.endTerminal(); } catch (e) {}
    }
    _syncCwd() {
      const cur = this.current;
      if (!cur || !cur.core) return;
      try {
        const sched = cur.core.scheduler && cur.core.scheduler();
        const root = sched && sched.root;
        if (root && root.rt && root.rt.cwd) this.cwd = root.rt.cwd;
      } catch (e) {}
    }
    _updateFromCore(core, io) {
      try {
        const sched = core.scheduler && core.scheduler();
        const root = sched && sched.root;
        if (root && root.rt) {
          if (root.rt.cwd) this.cwd = root.rt.cwd;
          if (root.rt.env && typeof root.rt.env.entries === 'function') {
            // keep the session environment; a shell's export rarely changes the parent
          }
        }
      } catch (e) {}
      if (io && io.hostExit !== null) return io.hostExit;
      return null;
    }
    async _runCore(kind, command, opts) {
      opts = opts || {};
      if (!isDirStat(this.fs.stat(this.cwd))) this.cwd = '/';
      const io = this._newIO(opts);
      const env = Object.assign({}, this.env, opts.env || {});
      env.PWD = this.cwd;
      let rootBytes, argv;
      if (kind === 'shell') {
        rootBytes = this._shellModule();
        argv = ['busybox.wasm', 'sh', '-c', String(command)];
      } else {
        rootBytes = this._shellModule();
        argv = ['busybox.wasm', 'sh', '-c', String(command)];
      }
      // The core asks the host for the terminal size while it is created, so
      // the current IO (with its rows/cols) must be installed first.
      this.host.__current = io;
      let core;
      try {
        core = global.WasmGenCore.create(this.host, {
          rootBytes, rootName: 'busybox.wasm', argv, env, cwd: this.cwd,
          interactive: !!opts.interactive, virtualTime: !!opts.virtualTime,
          pid: 1000, ppid: 1, umask: 0o022
        });
      } catch (e) {
        this.host.__current = null;
        throw e;
      }
      const cur = { core, io, started: Date.now() };
      this.current = cur;
      if (cur.core.scheduler) {
        const sch = cur.core.scheduler();
        sch.sliceMs = opts.sliceMs || 10;
        sch.pauseYieldMs = opts.pauseYieldMs !== undefined ? opts.pauseYieldMs
          : (this.system.options.pauseYieldMs !== undefined ? this.system.options.pauseYieldMs : 20);
        sch.stopWhenRootExits = true;
      }
      let timer = null;
      let timedOut = false;
      if (opts.timeout !== undefined && opts.timeout !== null && Number(opts.timeout) > 0) {
        timer = setTimeout(() => {
          timedOut = true; io.timedOut = true;
          this._abort(9);
        }, Number(opts.timeout));
      }
      let code = 0, thrown = null;
      try {
        code = await core.run();
      } catch (e) {
        thrown = e;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const hc = this._updateFromCore(core, io);
      if (hc !== null && (code === undefined || code === null)) code = hc;
      this.current = null;
      this.host.__current = null;
      const out = concat(io.stdout), errOut = concat(io.stderr);
      if (thrown) {
        const msg = (thrown && thrown.stack) ? thrown.stack : String(thrown);
        return { result: new Result(1, out, concat([errOut, utf8(msg + '\n')]), (Date.now() - cur.started) / 1000, timedOut), error: thrown };
      }
      if (timedOut) code = 124;
      return { result: new Result(code, out, errOut, (Date.now() - cur.started) / 1000, timedOut), error: null };
    }
    async run(command, opts) {
      opts = opts || {};
      return this._withLock(async () => {
        if (typeof opts.before === 'function') await opts.before();
        const r = await this._runCore('run', command, opts);
        this._lastResult = r.result;
        if (r.error) throw r.error;
        return r.result;
      });
    }
    async startShell(opts) {
      opts = opts || {};
      const io = this._newIO(Object.assign({}, opts, { interactive: true }));
      if (!isDirStat(this.fs.stat(this.cwd))) this.cwd = '/';
      const env = Object.assign({}, this.env, opts.env || {});
      env.PWD = this.cwd;
      // Install the IO before creating the core: the core reads the terminal
      // size during creation and must see this shell's rows/cols, not 24x80.
      this.host.__current = io;
      let core;
      try {
        core = global.WasmGenCore.create(this.host, {
          rootBytes: this._shellModule(), rootName: 'busybox.wasm',
          argv: ['busybox.wasm', 'sh', '-i'], env, cwd: this.cwd,
          interactive: true, virtualTime: !!opts.virtualTime, pid: 1000, ppid: 1, umask: 0o022
        });
      } catch (e) {
        this.host.__current = null;
        throw e;
      }
      if (core.scheduler) {
        const sch = core.scheduler();
        sch.sliceMs = opts.sliceMs || 10;
        sch.pauseYieldMs = opts.pauseYieldMs !== undefined ? opts.pauseYieldMs
          : (this.system.options.pauseYieldMs !== undefined ? this.system.options.pauseYieldMs : 20);
        sch.stopWhenRootExits = true;
      }
      const cur = { core, io, started: Date.now(), shell: true };
      this.current = cur;
      const done = (async () => {
        let code = 0, thrown = null;
        try { code = await core.run(); } catch (e) { thrown = e; }
        const hc = this._updateFromCore(core, io);
        if (hc !== null && (code === undefined || code === null)) code = hc;
        if (this.current === cur) this.current = null;
        this.host.__current = null;
        const out = concat(io.stdout), errOut = concat(io.stderr);
        if (thrown) {
          return new Result(1, out, concat([errOut, utf8(String(thrown.stack || thrown) + '\n')]), (Date.now() - cur.started) / 1000);
        }
        return new Result(code, out, errOut, (Date.now() - cur.started) / 1000);
      })();
      const handle = {
        feed: (bytes) => { core.feedTerminal(toBytes(bytes)); },
        write: (bytes) => { core.feedTerminal(toBytes(bytes)); },
        resize: (cols, rows) => { core.resizeTerminal(Number(cols), Number(rows)); },
        end: () => { core.endTerminal(); },
        exit: () => { core.endTerminal(); },
        stop: () => { this._abort(2); },
        done,
        core
      };
      if (opts.stdin !== undefined && opts.stdin !== null) handle.feed(opts.stdin);
      return handle;
    }
    _path(p) { return VF.resolveFrom(this.cwd, p); }
    write(path, data, opts) {
      return this._withLock(async () => {
        if (opts && typeof opts.before === 'function') await opts.before();
        const p = this._path(path);
        const e = this.fs.get(p);
        if (e && e.type === 'dir') throw err('EISDIR', p + ': a directory');
        this.fs.putDirect(p, toBytes(data), 0o644);
      });
    }
    read(path, opts) {
      return this._withLock(async () => {
        if (opts && typeof opts.before === 'function') await opts.before();
        const p = this._path(path);
        const e = this.fs.get(p);
        if (!e) throw err('ENOENT', path + ': no such file');
        if (e.type !== 'file') throw err('EINVAL', path + ': not a file');
        return Uint8Array.from(e.data);
      });
    }
    list(path, opts) {
      return this._withLock(async () => {
        if (opts && typeof opts.before === 'function') await opts.before();
        const p = this._path(path === undefined ? '/' : path);
        return this.fs.readdir(p).map((x) => x.name);
      });
    }
    remove(path) {
      return this._withLock(async () => {
        const p = this._path(path);
        const e = this.fs.get(p, false);
        if (!e) throw err('ENOENT', path + ': no such file');
        if (e.type === 'dir') this.fs.rmdir(p); else this.fs.unlink(p);
      });
    }
    async save() {
      return this._withLock(async () => {
        // A running shell keeps its cwd in the wasm runtime; copy it before
        // snapshotting so the saved session remembers where the user is.
        this._syncCwd();
        const items = [];
        const gone = new Set(this.base.keys());
        const seen = new Map();
        const codes = new Set();
        const paths = [...this.fs.entries.keys()].sort();
        const keep = (p) => !this._isUnsaved(p);
        const unchanged = (p, e) => {
          const b = this.base.get(p);
          return !!b && b[0] === e.mode &&
            (e.type === 'file' ? sameBytes(b[1], e.data)
              : (e.type === 'symlink' ? b[1] === e.target : b[1] === null));
        };
        // Prefer an unchanged path as the link name for a hard-linked file, so a
        // renamed link stays a hard link to the base file (and keeps its program).
        for (const p of paths) {
          const e = this.fs.entries.get(p);
          if (e.type !== 'file' || !keep(p) || !unchanged(p, e)) continue;
          if (!seen.has(e)) seen.set(e, p.slice(1));
        }
        for (const p of paths) {
          const e = this.fs.entries.get(p);
          if (e.type === 'chr' || p === '/' || p.startsWith('/proc/') || !keep(p)) continue;
          gone.delete(p);
          if (unchanged(p, e)) continue;
          const name = p.slice(1);
          const k = { name, mode: e.mode & 0o7777, mtime: e.mtimeMs || Date.now() };
          if (e.type === 'dir') {
            items.push(Object.assign(k, { type: '5' }));
          } else if (e.type === 'symlink') {
            items.push(Object.assign(k, { type: '2', linkname: e.target }));
          } else if (e.type === 'file' || e.type === 'chr') {
            if (seen.has(e)) {
              items.push(Object.assign(k, { type: '1', linkname: seen.get(e) }));
            } else {
              seen.set(e, name);
              items.push(Object.assign(k, { type: '0', data: e.data || new Uint8Array(0) }));
              if (e.data && e.data.length >= 4 && e.data[0] === 0x7f && e.data[1] === 0x45 &&
                  e.data[2] === 0x4c && e.data[3] === 0x46) {
                const h = sha256(e.data);
                if (this.codeCache.has(h)) codes.add(h);
              }
            }
          }
        }
        for (const h of [...codes].sort()) {
          items.push({ name: CODE + h, type: '0', mode: 0o644, mtime: Date.now(), data: this.codeCache.get(h) });
        }
        const state = { cwd: this.cwd, env: this.env, gone: [...gone].sort() };
        items.push({ name: STATE, type: '0', mode: 0o644, mtime: Date.now(), data: utf8(JSON.stringify(state)) });
        return makeTar(items);
      });
    }
    async load(bytes) {
      return this._withLock(async () => {
        const entries = parseTar(bytes);
        let state = null;
        for (const e of entries) {
          if (e.name === STATE) {
            state = JSON.parse(str(e.data));
          } else if (e.name.startsWith(CODE)) {
            this.codeCache.set(e.name.slice(CODE.length), Uint8Array.from(e.data));
          } else if (!this._isUnsaved('/' + e.name.replace(/^\/+/, ''))) {
            applyTarEntry(this.fs, e);
          }
        }
        if (state) {
          if (typeof state.cwd === 'string') this.cwd = state.cwd;
          if (state.env && typeof state.env === 'object') this.env = Object.assign({}, DEFAULT_ENV, state.env);
          for (const p0 of (state.gone || [])) {
            const p = norm('/' + String(p0).replace(/^\/+/, ''));
            if (p !== '/') this.fs.entries.delete(p);
          }
        }
        this.fs.touch();
        return this;
      });
    }
    stop() {
      this._abort(2);
    }
    _makeHost() {
      const self = this;
      const fs = this.fs;
      const fds = new Map();
      let nextFd = 10;
      const alloc = (o) => { const fd = nextFd++; fds.set(fd, o); return fd; };
      const getFd = (fd) => {
        const o = fds.get(fd);
        if (!o) throw err('EBADF');
        return o;
      };
      const io = () => self.host.__current || self._newIO({});
      const fileEntry = (o) => {
        const e = o.entry || fs.get(o.path);
        if (!e || e.type !== 'file') throw err('EBADF');
        return e;
      };
      const readFd = (fd, buf, off, len, pos) => {
        if (fd === 0) {
          const cur = io();
          const avail = cur.stdin.length - cur.stdinPos;
          if (avail <= 0) return 0;
          const n = Math.min(len, avail);
          for (let i = 0; i < n; i++) buf[off + i] = cur.stdin[cur.stdinPos + i];
          cur.stdinPos += n;
          return n;
        }
        if (fd === 1 || fd === 2) throw err('EBADF');
        const o = getFd(fd);
        if (o.kind === 'null' || o.kind === 'full') return 0;
        if (o.kind === 'zero') { for (let i = 0; i < len; i++) buf[off + i] = 0; return len; }
        if (o.kind === 'urandom') {
          const r = randBytes(len);
          for (let i = 0; i < len; i++) buf[off + i] = r[i];
          return len;
        }
        if (o.kind === 'tty') {
          const cur = io();
          const avail = cur.stdin.length - cur.stdinPos;
          if (avail <= 0) return 0;
          const n = Math.min(len, avail);
          for (let i = 0; i < n; i++) buf[off + i] = cur.stdin[cur.stdinPos + i];
          cur.stdinPos += n;
          return n;
        }
        const e = fileEntry(o);
        const start = (pos === undefined || pos === null) ? o.pos : Number(pos);
        if (start >= e.data.length) return 0;
        const n = Math.min(len, e.data.length - start);
        for (let i = 0; i < n; i++) buf[off + i] = e.data[start + i];
        if (pos === undefined || pos === null) o.pos = start + n;
        return n;
      };
      const writeFd = (fd, buf, off, len, pos) => {
        if (fd === 1 || fd === 2) {
          const cur = io();
          const b = Uint8Array.from(buf.subarray(off, off + len));
          const r = self._emit(cur, fd === 2 ? 'stderr' : 'stdout', b);
          return (r && typeof r.then === 'function') ? r.then(() => len) : len;
        }
        if (fd === 0) throw err('EBADF');
        const o = getFd(fd);
        if (o.kind === 'null') return len;
        if (o.kind === 'full') throw err('ENOSPC');
        if (o.kind === 'tty') {
          const cur = io();
          const b = Uint8Array.from(buf.subarray(off, off + len));
          const r = self._emit(cur, 'stdout', b);
          return (r && typeof r.then === 'function') ? r.then(() => len) : len;
        }
        if (o.kind === 'zero') throw err('EBADF');
        const e = fileEntry(o);
        const start = (o.flags & 0o2000) ? e.data.length
          : ((pos === undefined || pos === null) ? o.pos : Number(pos));
        const need = start + len;
        fs.setLength(e, Math.max(e.data.length, need));
        for (let i = 0; i < len; i++) e.data[start + i] = buf[off + i];
        if (pos === undefined || pos === null) o.pos = start + len;
        e.mtimeMs = Date.now();
        fs.touch(o.path);
        return len;
      };
      const statForFd = (fd) => {
        if (fd === 0 || fd === 1 || fd === 2) {
          const t = Date.now(), cur = io();
          return {
            dev: 1, ino: fd + 1, mode: S_IFCHR | 0o666, nlink: 1, uid: 0, gid: 0,
            rdev: 0, size: fd === 0 ? cur.stdin.length : 0, blksize: 4096, blocks: 0,
            atimeMs: t, mtimeMs: t, ctimeMs: t,
            isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false,
            isCharacterDevice: () => true
          };
        }
        const o = getFd(fd);
        if (o.kind === 'file') {
          const e = fileEntry(o);
          const size = e.data.length;
          return {
            dev: 1, ino: e.ino, mode: e.mode, nlink: e.nlink || 1,
            uid: e.uid || 0, gid: e.gid || 0, rdev: 0, size, blksize: 4096,
            blocks: Math.ceil(size / 512), atimeMs: e.atimeMs, mtimeMs: e.mtimeMs,
            ctimeMs: e.ctimeMs, isFile: () => true, isDirectory: () => false,
            isSymbolicLink: () => false, isCharacterDevice: () => false
          };
        }
        const t = Date.now();
        return {
          dev: 1, ino: 2, mode: S_IFCHR | 0o666, nlink: 1, uid: 0, gid: 0,
          rdev: 0, size: 0, blksize: 4096, blocks: 0,
          atimeMs: t, mtimeMs: t, ctimeMs: t,
          isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false,
          isCharacterDevice: () => true
        };
      };
      const host = {
        __current: null,
        open(p, flags, mode) {
          p = fs.resolve(p);
          if (p === '/dev/null') return alloc({ kind: 'null' });
          if (p === '/dev/zero') return alloc({ kind: 'zero' });
          if (p === '/dev/full') return alloc({ kind: 'full' });
          if (p === '/dev/tty') return alloc({ kind: 'tty' });
          if (p === '/dev/urandom' || p === '/dev/random') return alloc({ kind: 'urandom' });
          let e = fs.entries.get(p);
          const create = !!(flags & 0o100), excl = !!(flags & 0o200), trunc = !!(flags & 0o1000);
          if (!e) {
            if (!create) throw err('ENOENT');
            fs.parentOk(p);
            e = fs.add(p, {
              type: 'file', mode: S_IFREG | ((mode === undefined ? 0o666 : mode) & 0o7777),
              data: new Uint8Array(0)
            });
          } else if (excl && create) throw err('EEXIST');
          if (e.type === 'dir') throw err('EISDIR');
          if (e.type === 'symlink') throw err('ELOOP');
          if (trunc && ((flags & 3) !== 0)) { e.data = new Uint8Array(0); e._shared = false; e.mtimeMs = Date.now(); fs.touch(p); }
          return alloc({ kind: 'file', path: p, entry: e, pos: 0, flags: flags || 0 });
        },
        close(fd) {
          if (fd === 0 || fd === 1 || fd === 2) return 0;
          const o = fds.get(fd);
          if (!o) throw err('EBADF');
          fds.delete(fd);
          if (o.kind === 'file') {
            const e = o.entry || (o.path && fs.entries.get(o.path));
            if (e && e.type === 'file') fs.trim(e);
          }
          return 0;
        },
        read: readFd,
        write: writeFd,
        fstat(fd) { return statForFd(fd); },
        stat(p) { return fs.stat(p); },
        lstat(p) { return fs.lstat(p); },
        access(p, mode) {
          const e = fs.get(p);
          if (!e) throw err('ENOENT');
          const m = e.mode & 0o777;
          if ((mode & 1) && !(m & 0o111)) throw err('EACCES');
          if ((mode & 2) && !(m & 0o222)) throw err('EACCES');
          if ((mode & 4) && !(m & 0o444)) throw err('EACCES');
          return 0;
        },
        unlink(p) { fs.unlink(p); return 0; },
        rename(a, b) { fs.rename(a, b); return 0; },
        mkdir(p, mode) { fs.mkdir(p, mode); return 0; },
        rmdir(p) { fs.rmdir(p); return 0; },
        chmod(p, mode) { fs.chmod(p, mode); return 0; },
        fsync(fd) { return 0; },
        fdatasync(fd) { return 0; },
        ftruncate(fd, n) {
          const o = getFd(fd);
          if (o.kind !== 'file') throw err('EINVAL');
          const e = fileEntry(o);
          const size = Number(n);
          if (!Number.isFinite(size) || size < 0) throw err('EINVAL');
          fs.setLength(e, size);
          fs.touch(o.path);
          return 0;
        },
        fchmod(fd, mode) {
          const o = getFd(fd);
          if (o.kind !== 'file') return 0;
          const e = fileEntry(o);
          e.mode = (e.mode & ~0o7777) | (mode & 0o7777);
          fs.touch(o.path);
          return 0;
        },
        fchown(fd, uid, gid) {
          const o = getFd(fd);
          if (o.kind !== 'file') return 0;
          const e = fileEntry(o);
          if (uid !== undefined && Number(uid) >= 0) e.uid = Number(uid);
          if (gid !== undefined && Number(gid) >= 0) e.gid = Number(gid);
          fs.touch(o.path);
          return 0;
        },
        utimes(p, at, mt) { fs.utimes(p, at, mt); return 0; },
        realpath(p) {
          const rp = fs.resolve(p);
          if (!fs.entries.has(rp)) throw err('ENOENT');
          return rp;
        },
        readlink(p) { return fs.readlink(p); },
        symlink(target, p) { fs.symlink(target, p); return 0; },
        link(a, b) { fs.link(a, b); return 0; },
        readdir(p) { return fs.readdir(p); },
        readFile(p) { return fs.readFile(p); },
        readHead(p, n) { return fs.readHead(p, n); },
        randomBytes(n) { return randBytes(n); },
        umask() { return 0o022; },
        writeStderr(bytes) {
          const cur = io();
          const r = self._emit(cur, 'stderr', Uint8Array.from(bytes));
          return (r && typeof r.then === 'function') ? r.then(() => bytes.length) : bytes.length;
        },
        writeTerminal(fd, bytes) {
          const cur = io();
          const r = self._emit(cur, fd === 2 ? 'stderr' : 'stdout', Uint8Array.from(bytes));
          return (r && typeof r.then === 'function') ? r.then(() => bytes.length) : bytes.length;
        },
        now() { return Date.now(); },
        hrtimeNs() { return nowNs(); },
        yield() { return yieldPromise(); },
        pauseYieldMs: (self.system.options.pauseYieldMs !== undefined
          ? self.system.options.pauseYieldMs : 20),
        onPauseYield(sched, info) {
          const cb = self.system.options.onPauseYield;
          return typeof cb === 'function' ? cb(sched, info) : undefined;
        },
        sleep(ms) { return sleepPromise(ms); },
        sleepSync(ms) {
          const end = Date.now() + Math.max(0, Number(ms) || 0);
          while (Date.now() < end) { /* synchronous wait when no suspension is possible */ }
        },
        getuid() { return 0; },
        geteuid() { return 0; },
        getgid() { return 0; },
        getegid() { return 0; },
        userInfo(uid) {
          return { username: 'root', uid: 0, gid: 0, homedir: '/home', shell: '/bin/sh' };
        },
        memoryUsageRss() { return 16 * 1024 * 1024; },
        isatty(fd) {
          const cur = io();
          if (fd === 0 || fd === 1 || fd === 2) return !!cur.interactive;
          const o = fds.get(fd);
          return !!(cur.interactive && o && o.kind === 'tty');
        },
        ttySize(fd) {
          const cur = io();
          if (!cur.interactive) return null;
          return { rows: cur.rows || 24, cols: cur.cols || 80 };
        },
        watchSignal() { return false; },
        unwatchSignal() {},
        killSelf() {},
        installSigint() {},
        exit(code) { io().hostExit = Number(code) || 0; },
        strerror(code) { return strerror(code); },
        spawn(cmd, opts) {
          return { status: 127 << 8, signal: null, signalNumber: 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0) };
        },
        runSystem() { return { status: 127 << 8, signal: null, signalNumber: 0, signals: [] }; },
        findProgram(name) {
          name = basename(String(name || ''));
          if (!name) return null;
          const known = self.system.programRegistry.get(name);
          if (known) return known;
          const p = '/bin/' + name;
          let e = fs.entries.get(p);
          if (!e) return null;
          if (e.type === 'symlink') {
            try { e = fs.get(p); } catch (x) { e = null; }
            if (!e) return null;
          }
          if (e.type !== 'file') return null;
          if (e.program && self.system.programs.has(e.program)) {
            return { name: e.program, moduleBytes: self.system.programs.get(e.program) };
          }
          return null;
        },
        async materializeElf(absPath, cwd) {
          let p = absPath;
          if (p.charAt(0) !== '/') p = norm((cwd || self.cwd) + '/' + p);
          const e = fs.get(p);
          if (!e || e.type !== 'file') return null;
          const data = e.data;
          if (data.length < 4 || data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46)
            return null;
          const h = sha256(data);
          if (self.codeCache.has(h)) return self.codeCache.get(h);
          if (self.system.codeCache && self.system.codeCache.has(h)) {
            const cached = self.system.codeCache.get(h);
            self.codeCache.set(h, cached);
            return cached;
          }
          if (typeof self.system.materialize !== 'function')
            throw new Error("no materializer for ELF '" + p + "'");
          let wasm;
          try {
            wasm = await self.system.materialize(Uint8Array.from(data), p, self);
          } catch (x) {
            const text = String((x && x.message) || x || 'materializer failed').trim();
            const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
            throw new Error("cannot materialize '" + p + "': " +
                            (lines.length ? lines[lines.length - 1] : 'materializer failed'));
          }
          if (!wasm) throw new Error("materializer returned no wasm for '" + p + "'");
          wasm = toBytes(wasm);
          self.codeCache.set(h, wasm);
          if (self.system.codeCache) self.system.codeCache.set(h, wasm);
          return wasm;
        }
      };
      return host;
    }
  }

  global.VosJS = {
    boot, Session, Result, DEFAULT_ENV, strerror,
    packageVersion: '1'
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.VosJS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
