// An in-memory POSIX-like filesystem: inodes, directories as maps, hard links,
// symbolic links, character devices.  Everything is synchronous and lives until
// the page is closed.  Errors are Error objects with a POSIX name in `code`.
(function (root) {
  'use strict';

  const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFCHR = 0o020000;
  const O_ACCMODE = 3, O_CREAT = 0o100, O_EXCL = 0o200, O_TRUNC = 0o1000, O_APPEND = 0o2000,
    O_DIRECTORY = 0o200000, O_NOFOLLOW = 0o400000;
  const MAX_LINKS = 40;
  const enc = new TextEncoder();
  const EMPTY = new Uint8Array(0);

  function fail(code, what) {
    const e = new Error(code + (what ? ': ' + what : ''));
    e.code = code;
    throw e;
  }

  class Inode {
    constructor(ino, mode) {
      this.ino = ino;
      this.mode = mode;
      this.nlink = 0;
      this.uid = 0;
      this.gid = 0;
      this.atimeMs = this.mtimeMs = this.ctimeMs = Date.now();
      this.buf = EMPTY;      // regular file: capacity, only [0, size) is data
      this.size = 0;
      this.version = 0;      // regular file: grows with every change of the data
      this.owned = true;     // false: buf belongs to somebody else, copy before the first write
      this.entries = null;   // directory: name -> Inode
      this.parent = null;    // directory: for ".."
      this.target = '';      // symbolic link
      this.dev = '';         // character device: its name
    }
    get kind() { return this.mode & S_IFMT; }
    isFile() { return this.kind === S_IFREG; }
    isDirectory() { return this.kind === S_IFDIR; }
    isSymbolicLink() { return this.kind === S_IFLNK; }
    isCharacterDevice() { return this.kind === S_IFCHR; }
    resize(n) {
      this.version++;
      if (n > this.buf.length || !this.owned) {
        let cap = this.owned ? Math.max(256, this.buf.length) : n;
        while (cap < n) cap *= 2;
        const b = new Uint8Array(cap);
        b.set(this.buf.subarray(0, Math.min(this.size, n)));
        this.buf = b;
        this.owned = true;
      } else if (n < this.size) {
        this.buf.fill(0, n, this.size);   // a later growth must read zeros
      }
      this.size = n;
    }
    stat() {
      const size = this.isFile() ? this.size : this.isSymbolicLink() ? enc.encode(this.target).length
        : this.isDirectory() ? 4096 : 0;
      return {
        dev: 1, ino: this.ino, mode: this.mode, nlink: this.nlink, uid: this.uid, gid: this.gid, rdev: 0,
        size, blksize: 4096, blocks: Math.ceil(size / 512),
        atimeMs: this.atimeMs, mtimeMs: this.mtimeMs, ctimeMs: this.ctimeMs,
        isFile: () => this.isFile(), isDirectory: () => this.isDirectory(),
        isSymbolicLink: () => this.isSymbolicLink(), isCharacterDevice: () => this.isCharacterDevice()
      };
    }
  }

  class MemFs {
    constructor() {
      this.nextIno = 1;
      this.root = this._inode(S_IFDIR | 0o755);
      this.root.nlink = 2;
      this.root.parent = this.root;
    }
    _inode(mode) {
      const n = new Inode(this.nextIno++, mode);
      if (n.isDirectory()) n.entries = new Map();
      return n;
    }

    // ---- path lookup ----
    // Walks an absolute path.  Returns { dir, name, node }: node is null when only
    // the last component is missing; dir/name say where it would be.
    _walk(p, follow) {
      p = String(p);
      if (p === '') fail('ENOENT', p);
      let links = 0;
      let todo = p.split('/').filter((s) => s && s !== '.');
      const wantDir = /\/\.?$/.test(p) && todo.length > 0;
      let dir = this.root, name = '', node = this.root;
      while (todo.length) {
        if (!node.isDirectory()) fail('ENOTDIR', p);
        const s = todo.shift();
        if (s === '..') { node = node.parent; dir = node.parent; name = ''; continue; }
        dir = node;
        name = s;
        const next = dir.entries.get(s) || null;
        if (!next) {
          if (todo.length) fail('ENOENT', p);
          return { dir, name, node: null };
        }
        if (next.isSymbolicLink() && (todo.length || follow || wantDir)) {
          if (++links > MAX_LINKS) fail('ELOOP', p);
          todo = next.target.split('/').filter((x) => x && x !== '.').concat(todo);
          node = next.target.startsWith('/') ? this.root : dir;
          if (!todo.length) { dir = node.parent; name = ''; }
          continue;
        }
        node = next;
      }
      if (wantDir && !node.isDirectory()) fail('ENOTDIR', p);
      return { dir, name, node };
    }
    lookup(p, follow) {
      const r = this._walk(p, follow !== false);
      if (!r.node) fail('ENOENT', p);
      return r.node;
    }
    _attach(dir, name, node) {
      dir.entries.set(name, node);
      node.nlink++;
      if (node.isDirectory()) { node.parent = dir; node.nlink = 2; dir.nlink++; }
      dir.mtimeMs = dir.ctimeMs = node.ctimeMs = Date.now();
    }
    _detach(dir, name, node) {
      dir.entries.delete(name);
      if (node.isDirectory()) { dir.nlink--; node.nlink = 0; } else node.nlink--;
      dir.mtimeMs = dir.ctimeMs = node.ctimeMs = Date.now();
    }
    _create(p, node) {
      const r = this._walk(p, false);
      if (r.node) fail('EEXIST', p);
      this._attach(r.dir, r.name, node);
      return node;
    }

    // ---- calls, named as in node's fs ----
    stat(p) { return this.lookup(p).stat(); }
    lstat(p) { return this.lookup(p, false).stat(); }
    access(p, mode) {
      const n = this.lookup(p);
      // the user is root: only the x bit stops them
      if ((mode & 1) && !n.isDirectory() && !(n.mode & 0o111)) fail('EACCES', p);
    }
    mkdir(p, mode) { this._create(p, this._inode(S_IFDIR | ((mode === undefined ? 0o755 : mode) & 0o7777))); }
    rmdir(p) {
      const r = this._walk(p, false);
      if (!r.node) fail('ENOENT', p);
      if (!r.node.isDirectory()) fail('ENOTDIR', p);
      if (r.node === this.root || !r.name) fail('EBUSY', p);
      if (r.node.entries.size) fail('ENOTEMPTY', p);
      this._detach(r.dir, r.name, r.node);
    }
    unlink(p) {
      const r = this._walk(p, false);
      if (!r.node) fail('ENOENT', p);
      if (r.node.isDirectory()) fail('EISDIR', p);
      this._detach(r.dir, r.name, r.node);
    }
    link(a, b) {
      const n = this.lookup(a, false);
      if (n.isDirectory()) fail('EPERM', a);
      this._create(b, n);
    }
    symlink(target, p) {
      const n = this._inode(S_IFLNK | 0o777);
      n.target = String(target);
      this._create(p, n);
    }
    readlink(p) {
      const n = this.lookup(p, false);
      if (!n.isSymbolicLink()) fail('EINVAL', p);
      return n.target;
    }
    rename(a, b) {
      const from = this._walk(a, false);
      if (!from.node) fail('ENOENT', a);
      const to = this._walk(b, false);
      if (from.node === to.node) return;
      if (!from.name || (to.node && !to.name)) fail('EBUSY', a);
      if (from.node.isDirectory()) {
        for (let d = to.dir; ; d = d.parent) {
          if (d === from.node) fail('EINVAL', b);      // into itself
          if (d === this.root) break;
        }
      }
      if (to.node) {
        if (to.node.isDirectory()) {
          if (!from.node.isDirectory()) fail('EISDIR', b);
          if (to.node.entries.size) fail('ENOTEMPTY', b);
        } else if (from.node.isDirectory()) fail('ENOTDIR', b);
        this._detach(to.dir, to.name, to.node);
      }
      this._detach(from.dir, from.name, from.node);
      this._attach(to.dir, to.name, from.node);
    }
    chmod(p, mode) { this.chmodNode(this.lookup(p), mode); }
    chmodNode(n, mode) { n.mode = (n.mode & S_IFMT) | (mode & 0o7777); n.ctimeMs = Date.now(); }
    utimes(p, at, mt) {
      const n = this.lookup(p);
      const ms = (t) => (t instanceof Date ? t.getTime() : Number(t) * 1000);
      n.atimeMs = ms(at);
      n.mtimeMs = ms(mt);
      n.ctimeMs = Date.now();
    }
    realpath(p) {
      let n = this.lookup(p);
      if (!n.isDirectory()) {
        // the last component after all the links
        let path = String(p);
        for (let i = 0; ; i++) {
          const r = this._walk(path, false);
          if (!r.node.isSymbolicLink()) return this._dirPath(r.dir).replace(/\/$/, '') + '/' + r.name;
          if (i > MAX_LINKS) fail('ELOOP', p);
          path = r.node.target.startsWith('/') ? r.node.target : this._dirPath(r.dir) + '/' + r.node.target;
        }
      }
      return this._dirPath(n);
    }
    _dirPath(n) {
      const parts = [];
      while (n !== this.root) {
        let found = null;
        for (const [k, v] of n.parent.entries) if (v === n) { found = k; break; }
        if (found === null) fail('ENOENT');            // a removed directory
        parts.unshift(found);
        n = n.parent;
      }
      return '/' + parts.join('/');
    }
    readdir(p) {
      const n = this.lookup(p);
      if (!n.isDirectory()) fail('ENOTDIR', p);
      return [...n.entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([name, e]) => ({
        name, isFile: () => e.isFile(), isDirectory: () => e.isDirectory(),
        isSymbolicLink: () => e.isSymbolicLink(), isCharacterDevice: () => e.isCharacterDevice()
      }));
    }

    // An open file is { node, flags }.  It keeps the inode, so a removed or
    // renamed file stays readable through it, as POSIX wants.
    open(p, flags, mode) {
      flags = Number(flags) || 0;
      const r = this._walk(p, !(flags & O_NOFOLLOW) && !((flags & O_CREAT) && (flags & O_EXCL)));
      let n = r.node;
      if (n) {
        if ((flags & O_CREAT) && (flags & O_EXCL)) fail('EEXIST', p);
        if (n.isSymbolicLink()) fail('ELOOP', p);
        if (n.isDirectory() && (flags & O_ACCMODE)) fail('EISDIR', p);
        if ((flags & O_DIRECTORY) && !n.isDirectory()) fail('ENOTDIR', p);
        const acc = flags & O_ACCMODE;
        if ((flags & O_TRUNC) && acc && n.isFile()) { n.resize(0); n.mtimeMs = n.ctimeMs = Date.now(); }
      } else {
        if (!(flags & O_CREAT)) fail('ENOENT', p);
        if (/\/$/.test(p)) fail('EISDIR', p);
        n = this._inode(S_IFREG | ((mode === undefined ? 0o666 : mode) & 0o7777));
        this._attach(r.dir, r.name, n);
      }
      return { node: n, flags, pos: 0 };
    }
    read(f, buf, off, len, pos) {
      const n = f.node;
      if ((f.flags & O_ACCMODE) === 1) fail('EBADF');
      if (n.isDirectory()) fail('EISDIR');
      if (n.isCharacterDevice()) {
        if (n.dev === 'zero') { buf.fill(0, off, off + len); return len; }
        if (n.dev === 'urandom') {                      // the browser gives 64 KiB at a time
          for (let i = 0; i < len; i += 65536) crypto.getRandomValues(buf.subarray(off + i, off + Math.min(len, i + 65536)));
          return len;
        }
        return 0;                                       // null
      }
      const at = pos === undefined || pos === null ? f.pos : pos;
      const got = Math.max(0, Math.min(len, n.size - at));
      if (got) buf.set(n.buf.subarray(at, at + got), off);
      if (at === f.pos && (pos === undefined || pos === null)) f.pos += got;
      n.atimeMs = Date.now();
      return got;
    }
    write(f, buf, off, len, pos) {
      const n = f.node;
      if ((f.flags & O_ACCMODE) === 0) fail('EBADF');
      if (n.isCharacterDevice()) return len;
      // O_APPEND wins over any position, as on Linux
      const own = pos === undefined || pos === null;
      const at = (f.flags & O_APPEND) ? n.size : own ? f.pos : pos;
      if (at + len > n.size || !n.owned) n.resize(Math.max(n.size, at + len));
      n.buf.set(buf.subarray(off, off + len), at);
      n.version++;
      if (own) f.pos = at + len;
      n.mtimeMs = n.ctimeMs = Date.now();
      return len;
    }
    ftruncate(f, size) {
      if (!f.node.isFile() || (f.flags & O_ACCMODE) === 0) fail('EINVAL');
      f.node.resize(Number(size));
      f.node.mtimeMs = f.node.ctimeMs = Date.now();
    }

    // ---- for the host: whole files ----
    readFile(p) {
      const n = this.lookup(p);
      if (n.isDirectory()) fail('EISDIR', p);
      return n.buf.slice(0, n.size);
    }
    // share: keep the caller's array and copy it only before the first write
    writeFile(p, data, mode, share) {
      if (typeof data === 'string') data = enc.encode(data);
      const n = this._inode(S_IFREG | ((mode === undefined ? 0o644 : mode) & 0o7777));
      n.buf = share ? data : data.slice();
      n.size = data.length;
      n.owned = !share;
      return this._create(p, n);
    }
    mkdev(p, dev) {
      const n = this._inode(S_IFCHR | 0o666);
      n.dev = dev;
      return this._create(p, n);
    }
  }

  root.VosMemFs = { MemFs, fail };
})(typeof globalThis !== 'undefined' ? globalThis : self);
