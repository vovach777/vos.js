// pyodide_home.js — односторонний перенос старого /home из IDBFS Pyodide.
//
// Старый /home Pyodide лежит в IndexedDB: база '/home', хранилище 'FILE_DATA',
// ключ — путь, значение — {timestamp, mode, contents}.  Мы открываем её ТОЛЬКО
// на чтение, ничего не удаляем и не меняем ни в старой базе, ни в записях.
// Копируем в /home новой ОС:
//   * уже существующие файлы не перезаписываем (если не передано overwrite: true);
//   * базы sqlite, у которых есть файл «<база>-wal», не копируем и не открываем:
//     их надо сперва перевести в режим delete тем же Pyodide на КОПИИ.  Такие
//     базы перечисляются в отчёте (wal), вместе с их -wal/-shm/-journal.
//
//   VosPyodideHome.scan({indexedDB})
//     -> {exists, dbName, storeName, entries:[{path, bytes, mode, timestamp}], wal, walFiles}
//   VosPyodideHome.importHome(session, {indexedDB, target, overwrite})
//     -> {exists, target, imported, skipped, dirs, wal, walFiles}
(function (global) {
  'use strict';

  const DEFAULT_DB = '/home';
  const DEFAULT_STORE = 'FILE_DATA';
  const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000;
  const WAL_SUFFIXES = ['-wal', '-shm', '-journal'];

  function errText(e) { return String((e && e.message) || e || ''); }

  function asBytes(v) {
    if (v instanceof Uint8Array) return Uint8Array.from(v);
    if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
    if (ArrayBuffer.isView(v))
      return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
    if (Array.isArray(v)) return Uint8Array.from(v);
    if (typeof v === 'string') return new TextEncoder().encode(v);
    if (v === undefined || v === null) return new Uint8Array(0);
    throw new TypeError('IDBFS contents must be bytes, got ' + typeof v);
  }

  function normTarget(base) {
    let b = String(base || '/home');
    if (b.charAt(0) !== '/') b = '/' + b;
    b = b.replace(/\/+/g, '/');
    if (b.length > 1) b = b.replace(/\/+$/, '');
    return b;
  }

  function normalizeKey(key, dbName) {
    let p = String(key);
    if (!p || p === '.' || p === '..') return null;
    p = p.replace(/\/+/g, '/');
    if (p.charAt(0) !== '/') {
      const base = normTarget(dbName);
      const bare = base.slice(1);
      // Emscripten usually stores absolute paths, but accept relative keys too.
      if (p === bare || p.indexOf(bare + '/') === 0) p = '/' + p;
      else p = base + '/' + p;
    }
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p;
  }

  function mapPath(oldPath, dbName, target) {
    const oldBase = normTarget(dbName);
    const tgt = normTarget(target);
    if (oldBase !== '/' && (oldPath === oldBase || oldPath.indexOf(oldBase + '/') === 0))
      return tgt + oldPath.slice(oldBase.length);
    return oldPath;
  }

  // Open the old Emscripten IDBFS database read-only without creating it when
  // it does not exist.  If IndexedDB starts an upgrade (meaning there was no
  // database), the upgrade transaction is aborted so nothing is created.
  function openSource(idb, dbName) {
    return new Promise((resolve, reject) => {
      let req;
      try { req = idb.open(String(dbName)); }
      catch (e) { reject(e); return; }
      let upgrade = false;
      req.onupgradeneeded = function () {
        upgrade = true;
        try {
          const tx = req.transaction;
          if (tx && typeof tx.abort === 'function') tx.abort();
        } catch (e) {}
        try { if (req.result && typeof req.result.close === 'function') req.result.close(); } catch (e) {}
      };
      req.onsuccess = function () {
        if (upgrade) {
          try { req.result.close(); } catch (e) {}
          resolve({ exists: false });
          return;
        }
        resolve({ exists: true, db: req.result });
      };
      req.onerror = function () {
        if (upgrade) resolve({ exists: false });
        else reject(req.error || new Error('cannot open IDBFS database ' + dbName));
      };
      req.onblocked = function () {
        reject(new Error('IDBFS database ' + dbName + ' is blocked'));
      };
    });
  }

  function listKeys(db, storeName) {
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([storeName], 'readonly'); }
      catch (e) { reject(e); return; }
      const st = tx.objectStore(storeName);
      if (typeof st.getAllKeys === 'function') {
        const req = st.getAllKeys();
        req.onsuccess = () => resolve(Array.from(req.result || []));
        req.onerror = () => reject(req.error || new Error('IDBFS getAllKeys failed'));
        return;
      }
      const out = [];
      const req = st.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { resolve(out); return; }
        out.push(cur.key);
        cur.continue();
      };
      req.onerror = () => reject(req.error || new Error('IDBFS cursor failed'));
    });
  }

  function readValues(db, storeName, keys) {
    if (!keys.length) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([storeName], 'readonly'); }
      catch (e) { reject(e); return; }
      const st = tx.objectStore(storeName);
      const out = new Array(keys.length);
      let failure = null;
      for (let i = 0; i < keys.length; i++) {
        (function (i) {
          const req = st.get(keys[i]);
          req.onsuccess = () => { out[i] = req.result; };
          req.onerror = () => {
            failure = req.error || new Error('IDBFS get failed');
            try { tx.abort(); } catch (e) {}
          };
        })(i);
      }
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(failure || tx.error || new Error('IDBFS read failed'));
      tx.onabort = () => reject(failure || tx.error || new Error('IDBFS read aborted'));
    });
  }

  async function scan(options) {
    options = options || {};
    const idb = options.indexedDB || global.indexedDB;
    if (!idb) throw new Error('IndexedDB is not available');
    const dbName = options.dbName === undefined ? DEFAULT_DB : String(options.dbName);
    const storeName = options.storeName === undefined ? DEFAULT_STORE : String(options.storeName);
    const opened = await openSource(idb, dbName);
    if (!opened.exists)
      return { exists: false, dbName: dbName, storeName: storeName, entries: [], wal: [], walFiles: [] };
    const db = opened.db;
    try {
      if (!db.objectStoreNames || !db.objectStoreNames.contains(storeName))
        return { exists: false, dbName: dbName, storeName: storeName, entries: [], wal: [], walFiles: [] };
      const rawKeys = await listKeys(db, storeName);
      const all = [];
      for (const key of rawKeys) {
        const p = normalizeKey(key, dbName);
        if (p !== null) all.push({ key: key, path: p });
      }
      // A database with "<base>-wal" is in WAL mode: do not even read its bytes.
      const walBases = new Set();
      for (const it of all) {
        if (it.path.endsWith('-wal')) walBases.add(it.path.slice(0, -4));
      }
      const wal = Array.from(walBases).sort();
      const walFiles = new Set();
      for (const base of wal) {
        walFiles.add(base);
        for (const suf of WAL_SUFFIXES) walFiles.add(base + suf);
      }
      const keep = all.filter((it) => !walFiles.has(it.path));
      const values = await readValues(db, storeName, keep.map((it) => it.key));
      const entries = keep.map((it, i) => {
        const v = values[i] || {};
        return {
          path: it.path,
          bytes: asBytes(v.contents !== undefined ? v.contents : v.data),
          mode: Number(v.mode) || 0,
          timestamp: Number(v.timestamp) || 0
        };
      });
      return { exists: true, dbName: dbName, storeName: storeName, entries: entries,
               wal: wal, walFiles: Array.from(walFiles).sort() };
    } finally {
      try { db.close(); } catch (e) {}
    }
  }

  async function importHome(session, options) {
    options = options || {};
    const fs = session && session.fs ? session.fs : session;
    if (!fs || typeof fs.putDirect !== 'function')
      throw new TypeError('importHome(session): session with a VosFS is required');
    const target = normTarget(options.target || '/home');
    const overwrite = options.overwrite === true;
    const sc = await scan(options);
    const report = {
      exists: sc.exists, dbName: sc.dbName, storeName: sc.storeName, target: target,
      imported: [], skipped: [], dirs: [], wal: sc.wal.slice(), walFiles: sc.walFiles.slice()
    };
    if (!sc.exists) return report;
    const items = sc.entries.map((e) => {
      const p = mapPath(e.path, sc.dbName, target);
      return Object.assign({}, e, { dest: p });
    }).filter((e) => e.dest && e.dest !== '/' && e.dest !== target);
    // Directories first, then files, in a stable path order.
    items.sort((a, b) => {
      const ad = (a.mode & S_IFMT) === S_IFDIR ? 0 : 1;
      const bd = (b.mode & S_IFMT) === S_IFDIR ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : 0;
    });
    for (const it of items) {
      const p = it.dest;
      const isDir = (it.mode & S_IFMT) === S_IFDIR;
      const isLink = (it.mode & S_IFMT) === S_IFLNK;
      const perm = (it.mode & 0o7777) || (isDir ? 0o755 : 0o644);
      if (isDir) {
        if (fs.exists(p)) {
          const e = fs.lstat ? fs.lstat(p) : fs.get(p);
          if (e && e.type === 'dir') continue;
          report.skipped.push({ path: p, reason: 'exists' });
          continue;
        }
        fs.mkdirp(p, perm);
        report.dirs.push(p);
        continue;
      }
      if (fs.exists(p) && !overwrite) {
        report.skipped.push({ path: p, reason: 'exists' });
        continue;
      }
      try {
        fs.mkdirp(p.slice(0, p.lastIndexOf('/')) || '/');
        if (isLink && typeof fs.symlink === 'function') {
          const targetPath = new TextDecoder().decode(it.bytes);
          if (fs.exists(p) && overwrite) fs.unlink(p);
          fs.symlink(targetPath, p);
        } else {
          fs.putDirect(p, it.bytes, perm);
        }
        report.imported.push({ path: p, size: it.bytes.length });
      } catch (e) {
        report.skipped.push({ path: p, reason: 'error', error: errText(e) });
      }
    }
    return report;
  }

  const api = {
    DEFAULT_DB: DEFAULT_DB, DEFAULT_STORE: DEFAULT_STORE,
    scan: scan, migrate: importHome, importHome: importHome,
    _normalizeKey: normalizeKey, _mapPath: mapPath
  };
  global.VosPyodideHome = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
