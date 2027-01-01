// store_idb.js — хранилище сессий vos.js в IndexedDB.
// Чистый JS без глобалов node: IndexedDB передаётся хозяином (или берётся из
// globalThis.indexedDB в браузере). Работает и в worker, и в окне.
//
//   const store = await VosStore.open({dbName: 'vosjs', storeName: 'sessions'});
//   await store.load('work', session); // поднять сессию по имени
//   await store.save('work', session); // записать, если stateRevision изменился
//   const names = await store.list();  // ['work']
//   await store.delete('work');
//
// Две вкладки: save() атомарно в одной транзакции сверяет ревизию записи.
// Если её успела изменить другая вкладка (или сессию удалили), save() бросает
// ошибку с code === 'ECONFLICT' и ничего не пишет.
(function (global) {
  'use strict';

  const DEFAULT_DB = 'vosjs';
  const DEFAULT_STORE = 'sessions';
  let seq = 0;

  function storeError(code, message) {
    const e = new Error(message);
    e.code = code;
    e.name = 'VosStoreError';
    return e;
  }

  function newRev() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function')
        return global.crypto.randomUUID();
    } catch (e) {}
    seq++;
    return Date.now().toString(36) + '-' + seq.toString(36) + '-' +
           Math.floor(Math.random() * 0x100000000).toString(36);
  }

  function cloneBytes(data) {
    if (data instanceof Uint8Array) return Uint8Array.from(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data))
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    throw new TypeError('session data must be bytes (Uint8Array/ArrayBuffer)');
  }

  function openDatabase(idb, dbName, storeName, version) {
    return new Promise((resolve, reject) => {
      let req;
      try { req = idb.open(dbName, version); }
      catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName))
          db.createObjectStore(storeName, { keyPath: 'name' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || storeError('EIO', 'cannot open IndexedDB ' + dbName));
      req.onblocked = () => reject(storeError('EBUSY', 'IndexedDB ' + dbName + ' is blocked'));
    });
  }

  function requestToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || storeError('EIO', 'IndexedDB request failed'));
    });
  }

  function runTx(db, storeName, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([storeName], mode);
      const st = tx.objectStore(storeName);
      let value;
      let failure = null;
      try {
        value = fn(st, (abortError) => {
          failure = abortError;
          try { tx.abort(); } catch (e) {}
        });
      } catch (e) {
        try { tx.abort(); } catch (x) {}
        reject(e);
        return;
      }
      tx.oncomplete = () => {
        try { resolve(value && typeof value.then === 'function' ? value : value); }
        catch (e) { reject(e); }
      };
      tx.onerror = () => reject(failure || tx.error || storeError('EIO', 'IndexedDB transaction failed'));
      tx.onabort = () => reject(failure || tx.error || storeError('EIO', 'IndexedDB transaction aborted'));
    });
  }

  function metaOf(rec) {
    if (!rec) return null;
    return {
      name: rec.name, rev: rec.rev, updatedAt: rec.updatedAt,
      size: rec.size !== undefined ? rec.size
        : (rec.data && rec.data.length !== undefined ? rec.data.length : rec.data.byteLength || 0)
    };
  }

  class VosStore {
    constructor(db, idbFactory, dbName, storeName) {
      this.db = db;
      this.indexedDB = idbFactory;
      this.dbName = dbName;
      this.storeName = storeName;
      // session -> Map(name -> {revision, rev, updatedAt})
      this._known = new Map();
    }

    static async open(options) {
      options = options || {};
      const idb = options.indexedDB || global.indexedDB;
      if (!idb) throw storeError('ENOSYS', 'IndexedDB is not available');
      const dbName = options.dbName || DEFAULT_DB;
      const storeName = options.storeName || DEFAULT_STORE;
      const version = options.version === undefined ? 1 : Number(options.version);
      const db = await openDatabase(idb, dbName, storeName, version);
      return new VosStore(db, idb, dbName, storeName);
    }

    close() {
      if (this.db && typeof this.db.close === 'function') this.db.close();
      this.db = null;
    }

    async get(name) {
      const rec = await runTx(this.db, this.storeName, 'readonly', (st) => {
        return new Promise((resolve, reject) => {
          const req = st.get(String(name));
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error || storeError('EIO', 'IndexedDB get failed'));
        });
      });
      return metaOf(rec);
    }

    async listRecords() {
      const all = await runTx(this.db, this.storeName, 'readonly', (st) => {
        if (typeof st.getAll === 'function') {
          return requestToPromise(st.getAll());
        }
        // На случай очень старого IndexedDB без getAll: обойти курсором.
        return new Promise((resolve, reject) => {
          const out = [];
          const req = st.openCursor();
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur) { resolve(out); return; }
            out.push(cur.value);
            cur.continue();
          };
          req.onerror = () => reject(req.error || storeError('EIO', 'IndexedDB cursor failed'));
        });
      });
      return all.map(metaOf).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }

    async list() {
      const records = await this.listRecords();
      return records.map((r) => r.name);
    }

    // Raw bytes records (for OS packages stored by the userscript).
    async saveBytes(name, data) {
      name = String(name);
      const bytes = cloneBytes(data);
      const existing = await this.get(name);
      const rec = await this._saveRecord(name, bytes, existing ? existing.rev : null, true);
      return { name, rev: rec.rev, updatedAt: rec.updatedAt, size: rec.size };
    }

    async loadBytes(name) {
      name = String(name);
      const rec = await this.getRecord(name);
      if (!rec) throw storeError('ENOENT', "package '" + name + "': not found");
      return rec.data;
    }

    async getRecord(name) {
      name = String(name);
      const rec = await runTx(this.db, this.storeName, 'readonly', (st) => {
        return new Promise((resolve, reject) => {
          const req = st.get(name);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error || storeError('EIO', 'IndexedDB get failed'));
        });
      });
      if (!rec) return null;
      return {
        name: rec.name, data: cloneBytes(rec.data), rev: rec.rev,
        updatedAt: rec.updatedAt, size: rec.size
      };
    }

    // Записать готовые байты, только если запись всё ещё имеет ревизию
    // expectedRev (null — записи ещё нет).  Это одна транзакция с проверкой
    // rev; при гонке двух вкладок один вызов получит ECONFLICT.
    async putRecord(name, data, expectedRev, options) {
      name = String(name);
      const bytes = cloneBytes(data);
      const force = !!(options && (options.force || options.overwrite));
      const rec = await this._saveRecord(name, bytes, expectedRev || null, force);
      return { name: name, rev: rec.rev, updatedAt: rec.updatedAt, size: rec.size };
    }

    async has(name) {
      return (await this.get(name)) !== null;
    }

    _knownFor(session) {
      let m = this._known.get(session);
      if (!m) { m = new Map(); this._known.set(session, m); }
      return m;
    }

    async load(name, session) {
      name = String(name);
      if (!session || typeof session.load !== 'function')
        throw new TypeError('load(name, session): session with load(tar) is required');
      const rec = await runTx(this.db, this.storeName, 'readonly', (st) => {
        return new Promise((resolve, reject) => {
          const req = st.get(name);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error || storeError('EIO', 'IndexedDB get failed'));
        });
      });
      if (!rec) throw storeError('ENOENT', "session '" + name + "': not found");
      await session.load(cloneBytes(rec.data));
      this._knownFor(session).set(name, {
        revision: session.stateRevision ? session.stateRevision() : null,
        rev: rec.rev, updatedAt: rec.updatedAt
      });
      return session;
    }

    // Возвращает {name, rev, updatedAt, saved}. Если состояние сессии не
    // изменилось с прошлого save/load этого же имени, запись не делается вовсе.
    async save(name, session, options) {
      name = String(name);
      options = options || {};
      if (!session || typeof session.save !== 'function')
        throw new TypeError('save(name, session): session with save() is required');
      const force = !!(options.force || options.overwrite);
      const known = this._knownFor(session).get(name) || null;
      const revBefore = typeof session.stateRevision === 'function' ? session.stateRevision() : null;
      if (!force && known && revBefore !== null && known.revision === revBefore) {
        return { name, rev: known.rev, updatedAt: known.updatedAt, saved: false, unchanged: true };
      }

      // session.save() асинхронный; если между снимком и записью сессия успела
      // измениться, снимок делается заново, чтобы ревизия точно соответствовала байтам.
      let bytes;
      let revision;
      for (let i = 0; i < 5; i++) {
        const a = typeof session.stateRevision === 'function' ? session.stateRevision() : null;
        bytes = await session.save();
        const b = typeof session.stateRevision === 'function' ? session.stateRevision() : null;
        if (a === b) { revision = b; break; }
        if (i === 4) { bytes = await session.save(); revision = session.stateRevision(); }
      }
      const data = cloneBytes(bytes);
      const expectedRev = known ? known.rev : null;
      const rec = await this._saveRecord(name, data, expectedRev, force);
      this._knownFor(session).set(name, {
        revision: revision !== undefined ? revision
          : (typeof session.stateRevision === 'function' ? session.stateRevision() : null),
        rev: rec.rev, updatedAt: rec.updatedAt
      });
      return { name, rev: rec.rev, updatedAt: rec.updatedAt, size: rec.size, saved: true, unchanged: false };
    }

    _saveRecord(name, data, expectedRev, force) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction([this.storeName], 'readwrite');
        const st = tx.objectStore(this.storeName);
        let failure = null;
        let saved = null;
        let getReq;
        try { getReq = st.get(name); }
        catch (e) { reject(e); return; }
        getReq.onerror = () => {
          failure = getReq.error || storeError('EIO', 'IndexedDB get failed');
          try { tx.abort(); } catch (e) {}
        };
        getReq.onsuccess = () => {
          const cur = getReq.result || null;
          if (!force) {
            if (cur && cur.rev !== expectedRev) {
              failure = storeError('ECONFLICT',
                "session '" + name + "': another process has written it meanwhile; this one is not saved");
              try { tx.abort(); } catch (e) {}
              return;
            }
            if (!cur && expectedRev) {
              failure = storeError('ECONFLICT',
                "session '" + name + "': another process has deleted it meanwhile; this one is not saved");
              try { tx.abort(); } catch (e) {}
              return;
            }
          }
          const rec = {
            name: name, data: data, rev: newRev(),
            updatedAt: Date.now(), size: data.length
          };
          let putReq;
          try { putReq = st.put(rec); }
          catch (e) {
            failure = e;
            try { tx.abort(); } catch (x) {}
            return;
          }
          putReq.onsuccess = () => { saved = rec; };
          putReq.onerror = () => {
            failure = putReq.error || storeError('EIO', 'IndexedDB put failed');
            try { tx.abort(); } catch (e) {}
          };
        };
        tx.oncomplete = () => resolve(saved);
        tx.onerror = () => reject(failure || tx.error || storeError('EIO', 'IndexedDB transaction failed'));
        tx.onabort = () => reject(failure || tx.error || storeError('EIO', 'IndexedDB transaction aborted'));
      });
    }

    async delete(name) {
      name = String(name);
      return runTx(this.db, this.storeName, 'readwrite', (st) => {
        return new Promise((resolve, reject) => {
          let existed = false;
          const getReq = st.get(name);
          getReq.onsuccess = () => {
            existed = !!getReq.result;
            const delReq = st.delete(name);
            delReq.onsuccess = () => resolve(existed);
            delReq.onerror = () => reject(delReq.error || storeError('EIO', 'IndexedDB delete failed'));
          };
          getReq.onerror = () => reject(getReq.error || storeError('EIO', 'IndexedDB get failed'));
        });
      });
    }

    async remove(name) { return this.delete(name); }
  }

  global.VosStore = VosStore;
  if (typeof module !== 'undefined' && module.exports) module.exports = VosStore;
})(typeof globalThis !== 'undefined' ? globalThis : this);
