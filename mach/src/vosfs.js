// vosfs.js — in-memory filesystem, zip packages and tar sessions for vos.js.
// Pure JavaScript: no require/process/Buffer/fs/os, works in node and in a browser worker.
(function (global) {
  'use strict';

  const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFDIR = 0o040000;
  const S_IFLNK = 0o120000, S_IFCHR = 0o020000;
  const T = new TextEncoder();
  const D = new TextDecoder();

  function err(code, message) {
    const e = new Error(message || code);
    e.code = code;
    return e;
  }
  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return T.encode(String(v));
  }
  function utf8(s) { return T.encode(String(s)); }
  // Запас под данные файла растёт в разы (не на каждый кусок), но снаружи
  // видна только логическая длина: e.data — view длины файла, а его buffer
  // может быть больше.  Чужой снимок помечает запись _shared, и первая же
  // запись делает приватную копию, чтобы не портить снимок.
  function growCapacity(cur, need) {
    let cap = cur > 0 ? cur : Math.max(need, 64);
    if (cap < need) while (cap < need) cap *= 2;
    return cap;
  }
  function str(b) { return D.decode(b); }
  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const r = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { r.set(p, o); o += p.length; }
    return r;
  }
  function sameBytes(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function norm(p) {
    p = String(p === undefined || p === null ? '/' : p);
    if (p.indexOf('\0') >= 0) throw err('EINVAL');
    const abs = p.charAt(0) === '/';
    const out = [];
    for (const part of p.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { if (out.length) out.pop(); }
      else out.push(part);
    }
    return (abs || true ? '/' : '') + out.join('/');
  }
  function dirname(p) {
    p = norm(p);
    if (p === '/') return '/';
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  }
  function basename(p) {
    p = norm(p);
    if (p === '/') return '';
    return p.slice(p.lastIndexOf('/') + 1);
  }
  function resolveFrom(cwd, p) {
    p = String(p);
    return norm(p.charAt(0) === '/' ? p : (cwd || '/') + '/' + p);
  }

  function statObj(e, nlink) {
    const size = e.type === 'file' ? e.data.length
      : (e.type === 'symlink' ? e.target.length : (e.type === 'dir' ? 4096 : 0));
    return {
      dev: 1, ino: e.ino, mode: e.mode,
      nlink: nlink !== undefined ? nlink : (e.nlink || 1),
      uid: e.uid === undefined ? 0 : e.uid, gid: e.gid === undefined ? 0 : e.gid,
      rdev: 0, size, blksize: 4096, blocks: Math.ceil(size / 512),
      atimeMs: e.atimeMs, mtimeMs: e.mtimeMs, ctimeMs: e.ctimeMs,
      isFile: () => e.type === 'file',
      isDirectory: () => e.type === 'dir',
      isSymbolicLink: () => e.type === 'symlink',
      isCharacterDevice: () => e.type === 'chr'
    };
  }

  class VosFS {
    constructor() {
      this.entries = new Map();
      this.ino = 1;
      this.revision = 0;
      // Префиксы служебных путей (например /home/.tos): их запись не меняет
      // ревизию сессии и не вызывает сохранения.
      this.unsaved = [];
      this.mkdirp('/');
      for (const d of ['/bin', '/dev', '/etc', '/root', '/home', '/tmp', '/proc', '/proc/self',
                       '/proc/self/fd', '/dev/fd'])
        this.mkdirp(d);
      this.entries.get('/tmp').mode = S_IFDIR | 0o1777;
      this.add('/dev/null', { type: 'chr', mode: S_IFCHR | 0o666, data: new Uint8Array(0) });
      this.add('/dev/zero', { type: 'chr', mode: S_IFCHR | 0o666, data: new Uint8Array(0) });
      this.add('/dev/full', { type: 'chr', mode: S_IFCHR | 0o666, data: new Uint8Array(0) });
      // /dev/tty is not a directory entry, like in vos.py, but open('/dev/tty') works in the host.
    }
    newIno() { return this.ino++; }
    isUnsaved(p) {
      for (const prefix of (this.unsaved || [])) {
        const q = String(prefix).replace(/\/+$/, '');
        if (p === q || p.startsWith(q + '/')) return true;
      }
      return false;
    }
    touch(p) {
      if (this._quietRevision) return;
      if (p !== undefined && this.isUnsaved(norm(p))) return;
      this.revision++;
    }
    add(p, e) {
      if (!this._quietRevision && !this.isUnsaved(norm(p))) this.revision++;
      const t = Date.now();
      if (e.atimeMs === undefined) e.atimeMs = e.mtimeMs = e.ctimeMs = t;
      if (e.data === undefined) e.data = new Uint8Array(0);
      if (e.uid === undefined) e.uid = 0;
      if (e.gid === undefined) e.gid = 0;
      if (e.nlink === undefined) e.nlink = 1;
      if (!e.ino) e.ino = this.newIno();
      this.entries.set(norm(p), e);
      return e;
    }
    mkdirp(p, mode) {
      p = norm(p);
      if (p === '/') {
        if (!this.entries.has('/'))
          this.add('/', { type: 'dir', mode: S_IFDIR | ((mode === undefined ? 0o755 : mode) & 0o7777) });
        return;
      }
      let cur = '';
      for (const s of p.split('/').filter(Boolean)) {
        cur += '/' + s;
        if (!this.entries.has(cur)) {
          this.add(cur, { type: 'dir', mode: S_IFDIR | ((mode === undefined ? 0o755 : mode) & 0o7777) });
        }
      }
    }
    putDirect(p, data, mode) {
      this.mkdirp(dirname(p));
      const e = this.add(p, {
        type: 'file', mode: S_IFREG | ((mode === undefined ? 0o644 : mode) & 0o7777),
        data: Uint8Array.from(toBytes(data)), _shared: false
      });
      return e;
    }
    // Сделать буфер e.data достаточно большим для need байт, сохранив
    // логическую длину.  Если буфер помечен общим со снимком, копировать.
    ensureCapacity(e, need) {
      const old = e.data || new Uint8Array(0);
      const len = old.length;
      const cap = old.buffer ? old.buffer.byteLength : len;
      if (!e._shared && need <= cap) return;
      const newCap = need > len ? growCapacity(e._shared ? len : cap, need)
        : (e._shared ? len : cap);
      if (!e._shared && newCap === cap) return;
      const buf = new Uint8Array(newCap);
      buf.set(old);
      e.data = new Uint8Array(buf.buffer, 0, len);
      e._shared = false;
    }
    // Единое правило изменения логической длины файла: при росте новый
    // хвост обнуляется (в запасе буфера могли остаться старые байты), при
    // той же длине запись всё равно получит приватный буфер, если он общий
    // со снимком.  Через этот метод идут и write, и ftruncate.
    setLength(e, size) {
      const oldLen = e.data ? e.data.length : 0;
      if (size > oldLen) {
        this.ensureCapacity(e, size);
        e.data = new Uint8Array(e.data.buffer, 0, size);
        e.data.fill(0, oldLen, size);
      } else if (size < oldLen) {
        e.data = new Uint8Array(e.data.buffer, 0, size);
      } else {
        this.ensureCapacity(e, size);
      }
    }
    // После закрытия файла не держать запас памяти: оставить ровно длину.
    trim(e) {
      if (!e || e.type !== 'file' || !e.data) return;
      if (e.data.buffer && e.data.buffer.byteLength > e.data.length) {
        const exact = new Uint8Array(e.data.length);
        exact.set(e.data);
        e.data = exact;
        e._shared = false;
      }
    }
    // --- path resolution -------------------------------------------------
    resolve(p, depth) {
      depth = depth || 0;
      if (depth > 16) throw err('ELOOP');
      p = norm(p);
      if (p === '/') return '/';
      const segs = p.split('/').filter(Boolean);
      let cur = '';
      for (let i = 0; i < segs.length; i++) {
        cur += '/' + segs[i];
        const e = this.entries.get(cur);
        if (e && e.type === 'symlink') {
          let target = e.target;
          if (target.charAt(0) !== '/') target = dirname(cur) + '/' + target;
          const rest = segs.slice(i + 1).join('/');
          return this.resolve(target + (rest ? '/' + rest : ''), depth + 1);
        }
      }
      return p;
    }
    resolveParent(p) {
      p = norm(p);
      const par = this.resolve(dirname(p));
      return { par, path: par === '/' ? '/' + basename(p) : par + '/' + basename(p) };
    }
    get(p, follow) {
      if (follow === false) {
        const rp = this.resolveParent(p);
        return this.entries.get(rp.path);
      }
      return this.entries.get(this.resolve(p));
    }
    exists(p) { return !!this.entries.get(this.resolve(p)); }
    nlinkOf(e, p) {
      if (e.type !== 'dir') return e.nlink || 1;
      let n = 2;
      for (const [k, ce] of this.entries) {
        if (k !== p && ce.type === 'dir' && dirname(k) === p) n++;
      }
      return n;
    }
    stat(p) {
      const rp = this.resolve(p);
      const e = this.entries.get(rp);
      if (!e) throw err('ENOENT');
      return statObj(e, this.nlinkOf(e, rp));
    }
    lstat(p) {
      const rp = this.resolveParent(p).path;
      const e = this.entries.get(rp);
      if (!e) throw err('ENOENT');
      return statObj(e, this.nlinkOf(e, rp));
    }
    parentOk(p) {
      const e = this.entries.get(this.resolve(dirname(p)));
      if (!e) throw err('ENOENT');
      if (e.type !== 'dir') throw err('ENOTDIR');
    }
    readdir(p) {
      p = this.resolve(p);
      const e = this.entries.get(p);
      if (!e) throw err('ENOENT');
      if (e.type !== 'dir') throw err('ENOTDIR');
      const names = new Set();
      for (const k of this.entries.keys()) {
        if (k === p) continue;
        if (dirname(k) === p) names.add(basename(k));
      }
      return [...names].sort().map((name) => {
        const ne = this.entries.get(p === '/' ? '/' + name : p + '/' + name);
        return {
          name,
          isFile: () => !!ne && ne.type === 'file',
          isDirectory: () => !!ne && ne.type === 'dir',
          isSymbolicLink: () => !!ne && ne.type === 'symlink'
        };
      });
    }
    unlink(p) {
      const rp = this.resolveParent(p);
      const e = this.entries.get(rp.path);
      if (!e) throw err('ENOENT');
      if (e.type === 'dir') throw err('EISDIR');
      if (e.nlink > 0) e.nlink--;
      this.entries.delete(rp.path);
      this.touch(rp.path);
    }
    rmdir(p) {
      const rp = this.resolveParent(p);
      const e = this.entries.get(rp.path);
      if (!e) throw err('ENOENT');
      if (e.type !== 'dir') throw err('ENOTDIR');
      if (this.readdir(rp.path).length) throw err('ENOTEMPTY');
      if (rp.path === '/') throw err('EBUSY');
      this.entries.delete(rp.path);
      this.touch(rp.path);
    }
    rename(a, b) {
      const ra = this.resolveParent(a), rb = this.resolveParent(b);
      const e = this.entries.get(ra.path);
      if (!e) throw err('ENOENT');
      const be = this.entries.get(rb.path);
      if (be && be.type === 'dir' && e.type !== 'dir') throw err('EISDIR');
      this.parentOk(rb.path);
      this.entries.delete(ra.path);
      this.entries.set(rb.path, e);
      this.touch(this.isUnsaved(ra.path) && !this.isUnsaved(rb.path) ? rb.path : ra.path);
    }
    mkdir(p, mode) {
      p = this.resolve(p);
      if (this.entries.has(p)) throw err('EEXIST');
      this.parentOk(p);
      this.add(p, { type: 'dir', mode: S_IFDIR | ((mode === undefined ? 0o755 : mode) & 0o7777) });
      this.touch(p);
    }
    chmod(p, mode) {
      const e = this.get(p);
      if (!e) throw err('ENOENT');
      e.mode = (e.mode & ~0o7777) | (mode & 0o7777);
      this.touch(p);
    }
    chown(p, uid, gid) {
      const e = this.get(p);
      if (!e) throw err('ENOENT');
      if (uid !== undefined && uid !== null && Number(uid) >= 0) e.uid = Number(uid);
      if (gid !== undefined && gid !== null && Number(gid) >= 0) e.gid = Number(gid);
      this.touch(p);
    }
    utimes(p, at, mt) {
      const e = this.get(p);
      if (!e) throw err('ENOENT');
      const conv = (v) => {
        if (v instanceof Date) return v.getTime();
        v = Number(v);
        return v < 1e12 ? v * 1000 : v;
      };
      if (at !== undefined && at !== null) e.atimeMs = conv(at);
      if (mt !== undefined && mt !== null) e.mtimeMs = conv(mt);
      e.ctimeMs = Date.now();
      this.touch(p);
    }
    readlink(p) {
      const e = this.get(p, false);
      if (!e) throw err('ENOENT');
      if (e.type !== 'symlink') throw err('EINVAL');
      return e.target;
    }
    symlink(target, p) {
      p = this.resolve(p);
      if (this.entries.has(p)) throw err('EEXIST');
      this.parentOk(p);
      this.add(p, { type: 'symlink', mode: S_IFLNK | 0o777, target: String(target) });
      this.touch(p);
    }
    link(a, b, count) {
      const ae = this.get(a);
      if (!ae) throw err('ENOENT');
      if (ae.type === 'dir') throw err('EPERM');
      b = this.resolve(b);
      if (this.entries.has(b)) throw err('EEXIST');
      this.parentOk(b);
      if (count !== false) ae.nlink = (ae.nlink || 1) + 1;
      this.entries.set(b, ae);
      this.touch(b);
    }
    readFile(p) {
      const e = this.get(p);
      if (!e) throw err('ENOENT');
      if (e.type === 'dir') throw err('EISDIR');
      return Uint8Array.from(e.data || []);
    }
    readHead(p, n) {
      const e = this.get(p);
      if (!e) throw err('ENOENT');
      if (e.type !== 'file') throw err('EISDIR');
      return Uint8Array.from(e.data.subarray(0, n));
    }
    // snapshot of the tree for session diffing: path -> [mode, data|target]
    snapshot() {
      const m = new Map();
      for (const [p, e] of this.entries) {
        if (e.type === 'chr' || p.startsWith('/proc/')) continue;
        if (e.type === 'file') e._shared = true;
        m.set(p, [e.mode, e.type === 'file' ? e.data : (e.type === 'symlink' ? e.target : null)]);
      }
      return m;
    }
    writeTreeFile(p, data, mode) { return this.putDirect(p, data, mode); }
  }

  // --- SHA-256 (used to cache materialized ELF code) ----------------------
  const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  function sha256(data) {
    data = toBytes(data);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const W = new Uint32Array(64);
    const len = data.length;
    const total = ((len + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(data); buf[len] = 0x80;
    const bits = BigInt(len) * 8n;
    for (let i = 0; i < 8; i++) buf[total - 1 - i] = Number((bits >> BigInt(8 * i)) & 255n);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) {
        W[i] = ((buf[off + i * 4] << 24) | (buf[off + i * 4 + 1] << 16) |
          (buf[off + i * 4 + 2] << 8) | buf[off + i * 4 + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
        const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0;
      H[3] = (H[3] + d) >>> 0; H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    let out = '';
    for (let i = 0; i < 8; i++) out += H[i].toString(16).padStart(8, '0');
    return out;
  }

  // --- ZIP (store + deflate via DecompressionStream) ------------------------
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') throw err('ENOTSUP', 'DecompressionStream is not available');
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const parts = [];
    const readAll = (async () => {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        parts.push(r.value);
      }
    })();
    const writeAll = (async () => {
      const one = toBytes(bytes);
      await writer.write(one);
      await writer.close();
    })();
    await Promise.all([readAll, writeAll]);
    return concat(parts);
  }
  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
  async function unzip(bytes) {
    bytes = toBytes(bytes);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
      if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw err('EINVAL', 'not a zip file');
    const count = u16(bytes, eocd + 10);
    let off = u32(bytes, eocd + 16);
    const out = new Map();
    for (let n = 0; n < count; n++) {
      if (u32(bytes, off) !== 0x02014b50) throw err('EINVAL', 'bad zip central directory');
      const method = u16(bytes, off + 10);
      const compSize = u32(bytes, off + 20);
      const nameLen = u16(bytes, off + 28);
      const extraLen = u16(bytes, off + 30);
      const commentLen = u16(bytes, off + 32);
      const localOff = u32(bytes, off + 42);
      const name = str(bytes.subarray(off + 46, off + 46 + nameLen));
      off += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;
      if (u32(bytes, localOff) !== 0x04034b50) throw err('EINVAL', 'bad zip local header');
      const ln = u16(bytes, localOff + 26), le = u16(bytes, localOff + 28);
      const dataStart = localOff + 30 + ln + le;
      const comp = bytes.subarray(dataStart, dataStart + compSize);
      if (method === 0) out.set(name, Uint8Array.from(comp));
      else if (method === 8) out.set(name, await inflateRaw(comp));
      else throw err('ENOTSUP', 'zip compression method ' + method);
    }
    return out;
  }

  // --- TAR (ustar + pax; compatible with Python tarfile PAX_FORMAT) ---------
  function octal(v, n) {
    return v.toString(8).padStart(n - 1, '0').slice(-(n - 1)) + '\0';
  }
  function makeHeader(name, opts) {
    const h = new Uint8Array(512);
    const put = (s, off, maxLen) => {
      const b = utf8(s);
      h.set(b.subarray(0, maxLen), off);
    };
    put(name, 0, 100);
    put(octal(opts.mode & 0o7777, 8), 100, 8);
    put(octal(0, 8), 108, 8);
    put(octal(0, 8), 116, 8);
    put(octal(opts.size || 0, 12), 124, 12);
    put(octal(Math.floor((opts.mtime || 0) / 1000), 12), 136, 12);
    for (let i = 148; i < 156; i++) h[i] = 32;
    h[156] = (opts.type || '0').charCodeAt(0);
    put(opts.linkname || '', 157, 100);
    put('ustar\0', 257, 6);
    put('00', 263, 2);
    put('root', 265, 32);
    put('root', 297, 32);
    put(octal(0, 8), 329, 8);
    put(octal(0, 8), 337, 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i];
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    return h;
  }
  function paxData(fields) {
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
      const body = ' ' + k + '=' + v + '\n';
      let len = utf8(body).length;
      for (;;) {
        const total = String(len + String(len).length).length + utf8(body).length;
        if (total === len) break;
        len = total;
      }
      parts.push(utf8(String(len) + body));
    }
    return concat(parts);
  }
  function tarHeaderFor(name, opts) {
    const out = [];
    const nb = utf8(name).length;
    const lb = utf8(opts.linkname || '').length;
    if (nb > 100 || lb > 100) {
      const pax = {};
      if (nb > 100) pax.path = name;
      if (lb > 100) pax.linkpath = opts.linkname;
      const data = paxData(pax);
      out.push(makeHeader('PaxHeaders/' + basename(name).slice(0, 80), { type: 'x', mode: 0o644, size: data.length, mtime: opts.mtime }));
      out.push(data);
      if (data.length % 512) out.push(new Uint8Array(512 - (data.length % 512)));
    }
    const shortName = nb > 100 ? basename(name).slice(0, 99) : name;
    const shortLink = lb > 100 ? '' : (opts.linkname || '');
    out.push(makeHeader(shortName, { type: opts.type, mode: opts.mode, size: opts.size || 0,
      mtime: opts.mtime, linkname: shortLink }));
    return out;
  }
  function makeTar(items) {
    const parts = [];
    for (const it of items) {
      const data = it.data || new Uint8Array(0);
      const hs = tarHeaderFor(it.name, { type: it.type || '0', mode: it.mode === undefined ? 0o644 : it.mode,
        size: data.length, mtime: it.mtime || Date.now(), linkname: it.linkname || '' });
      for (const x of hs) parts.push(x);
      if (data.length) {
        parts.push(toBytes(data));
        const pad = (512 - (data.length % 512)) % 512;
        if (pad) parts.push(new Uint8Array(pad));
      }
    }
    parts.push(new Uint8Array(1024));
    return concat(parts);
  }
  function parseOctal(b, off, len) {
    let s = '';
    for (let i = off; i < off + len; i++) {
      const c = b[i];
      if (!c || c === 32) continue;
      if (c < 48 || c > 55) break;
      s += String.fromCharCode(c);
    }
    return s ? parseInt(s, 8) : 0;
  }
  function cstrField(b, off, len) {
    let n = 0;
    while (n < len && b[off + n]) n++;
    return D.decode(b.subarray(off, off + n));
  }
  function parsePax(data) {
    const fields = {};
    const s = str(data);
    let i = 0;
    while (i < s.length) {
      const sp = s.indexOf(' ', i);
      if (sp < 0) break;
      const len = parseInt(s.slice(i, sp), 10);
      if (!len) break;
      const rec = s.slice(sp + 1, i + len - 1);
      const eq = rec.indexOf('=');
      if (eq >= 0) fields[rec.slice(0, eq)] = rec.slice(eq + 1);
      i += len;
    }
    return fields;
  }
  function parseTar(bytes) {
    bytes = toBytes(bytes);
    const out = [];
    let off = 0, pax = {}, longName = null, longLink = null;
    while (off + 512 <= bytes.length) {
      let allZero = true;
      for (let i = 0; i < 512; i++) if (bytes[off + i]) { allZero = false; break; }
      if (allZero) break;
      const rawName = cstrField(bytes, off, 100);
      const prefix = cstrField(bytes, off + 345, 155);
      let name = prefix ? prefix + '/' + rawName : rawName;
      const mode = parseOctal(bytes, off + 100, 8);
      const size = parseOctal(bytes, off + 124, 12);
      const mtime = parseOctal(bytes, off + 136, 12) * 1000;
      const type = String.fromCharCode(bytes[off + 156] || 48);
      const linkname = cstrField(bytes, off + 157, 100);
      const dataOff = off + 512;
      const data = bytes.subarray(dataOff, dataOff + size);
      off = dataOff + Math.ceil(size / 512) * 512;
      if (type === 'x') { Object.assign(pax, parsePax(data)); continue; }
      if (type === 'g') continue;
      if (type === 'L') { longName = str(data).replace(/\0+$/, ''); continue; }
      if (type === 'K') { longLink = str(data).replace(/\0+$/, ''); continue; }
      if (pax.path !== undefined) name = pax.path;
      if (longName !== null) { name = longName; longName = null; }
      let link = linkname;
      if (pax.linkpath !== undefined) link = pax.linkpath;
      if (longLink !== null) { link = longLink; longLink = null; }
      pax = {};
      if (!name) continue;
      out.push({
        name: name.replace(/^\/+/, ''),
        type: type === '\0' ? '0' : type,
        mode, mtime, linkname: link, data: Uint8Array.from(data)
      });
    }
    return out;
  }

  // Put a tar entry into the filesystem (used by Session.load).
  function applyTarEntry(fs, e) {
    const p = '/' + e.name.replace(/^\/+/, '');
    if (e.type === '5') {
      if (!fs.exists(p)) fs.mkdirp(p);
      const en = fs.entries.get(p);
      if (en) { en.mode = S_IFDIR | (e.mode & 0o7777); if (e.mtime) en.mtimeMs = e.mtime; }
    } else if (e.type === '2') {
      if (fs.entries.has(p)) fs.entries.delete(p);
      fs.mkdirp(dirname(p));
      fs.symlink(e.linkname, p);
      const en = fs.entries.get(p);
      if (en && e.mtime) en.mtimeMs = e.mtime;
    } else if (e.type === '1') {
      const target = fs.get('/' + e.linkname.replace(/^\/+/, ''));
      if (target) {
        fs.mkdirp(dirname(p));
        target.nlink = (target.nlink || 1) + 1;
        fs.entries.set(p, target);
      }
    } else if (e.type === '0' || e.type === '7') {
      fs.mkdirp(dirname(p));
      const en = fs.putDirect(p, e.data, e.mode);
      if (e.mtime) en.mtimeMs = e.mtime;
    }
  }

  // Simple package installer: zip -> package.json, code/*.wasm, files/*.
  async function readPackage(bytes) {
    const z = await unzip(bytes);
    if (!z.has('package.json')) throw err('EINVAL', 'package has no package.json');
    const info = JSON.parse(str(z.get('package.json')));
    if (info.format && info.format !== 'vos-wasm-package')
      throw err('EINVAL', 'unsupported package format: ' + info.format);
    const programs = new Map();
    const progMap = info.programs || {};
    for (const [name, member] of Object.entries(progMap)) {
      if (!z.has(member)) throw err('ENOENT', 'package ' + info.name + ': missing ' + member);
      programs.set(name, { name, bytes: z.get(member) });
    }
    const files = new Map();
    for (const [name, data] of z) {
      if (name.startsWith('files/') && !name.endsWith('/')) files.set(name.slice(6), data);
    }
    return { info, programs, files };
  }

  global.VosFS = {
    VosFS, readPackage, unzip, makeTar, parseTar, applyTarEntry, sha256,
    S_IFMT, S_IFREG, S_IFDIR, S_IFLNK, S_IFCHR,
    toBytes, utf8, str, concat, sameBytes, norm, dirname, basename, resolveFrom, err
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.VosFS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
