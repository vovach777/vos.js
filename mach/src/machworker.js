// machworker.js — машина vos.js под протокол MACH из TamperOS (tos3).
//
// Конверт: {k, id}.  Команды:
//   init {base, runner?, python3?, packageUrls?, store?, maxOut?} поднять машину
//                                      (пакеты берутся с base; python3 или packageUrls
//                                      задают адрес отдельного пакета, например python3.vwpk)
//   cmd {line, cwd?}                sh -c строка
//   cell {code}                      ячейка долгоживущего python3
//   tvp {doc}                        документ ТВП (runner_tamperos.py из init)
//   intr {req?|slot?}               Ctrl-C (0x03) ячейке/слоту
//   write {path, data}              записать файл (перезаписывает)
//   read {path}                      прочитать файл
//   ls {path?}                       список каталога
//   save / load {data}              сессия (tar)
//   importHome {path?}              разовый перенос старого /home из IDBFS Pyodide
//   stop                              остановить текущую работу, файлы остаются
// Ответы: {k:'ready', applets} | {k:'bootfail', error}; на запрос —
//   {k:'done', id, ...} или {k:'fail', id, error}.  Вывод по ходу:
//   {k:'out', id, fd, text}; события ядра Python: {k:'slot', ...}, {k:'slotend', ...}.
'use strict';

const HOME = '/home';
const OPTS = { copyStack: true, yieldLoops: 100000, optimize: true };
const DEFAULT_MAX_OUT = 1 << 20;
const KDIR = HOME + '/.tos';

let base = '', runner = '';
let sys = null, session = null, cellSession = null;
let ready = null;
let kern = null;
let cellSeq = 0, slotSeq = 0;
let loadedPackages = new Set();
let maxOut = DEFAULT_MAX_OUT;
let store = null, storeName = '';
let lastSavedRevision = null, lastSavedData = null;
let templateSnap = null, storeBaseSnap = null, storeRecordRev = null, pendingMerged = false;
let pendingConflicts = [], pendingCopies = [], pendingPulledConflicts = [];
const OUT_FLUSH_MS = 100;

function stateRevisionNow() {
  try { return session ? session.stateRevision() : null; } catch (e) { return null; }
}

function storeErrorResult(e) {
  const msg = errText(e);
  return { storeError: msg, persistError: msg };
}

// ---- снимок файловой системы и слияние сессий --------------------------
// Снимок — Map путь -> {type, mode, data?, target?, link?}.  Ссылка link
// хранит путь первого файла того же inode: по ней при переносе в другую
// машину восстанавливается жёсткая ссылка, а не отдельная копия.
function fileSnapshot(f) {
  f = f || (session && session.fs);
  const map = new Map();
  if (!f) return map;
  const byObj = new Map();
  for (const [p, e] of f.entries) {
    if (p === '/' || p.startsWith('/proc/') || e.type === 'chr') continue;
    if (session && session._isUnsaved && session._isUnsaved(p)) continue;
    const mode = e.mode & 0o7777;
    if (e.type === 'dir') {
      map.set(p, { type: 'dir', mode: mode });
    } else if (e.type === 'symlink') {
      map.set(p, { type: 'symlink', mode: mode, target: String(e.target) });
    } else if (e.type === 'file') {
      // Снимок держит ссылку на data живого файла: следующая запись
      // должна сделать приватную копию, иначе снимок изменится вместе с ним.
      e._shared = true;
      const first = byObj.get(e);
      if (first !== undefined) {
        map.set(p, { type: 'file', mode: mode, data: e.data || new Uint8Array(0), link: first });
      } else {
        byObj.set(e, p);
        map.set(p, { type: 'file', mode: mode, data: e.data || new Uint8Array(0) });
      }
    }
  }
  return map;
}

function cloneEntry(e) {
  if (!e) return e;
  if (e.type === 'symlink') return { type: 'symlink', mode: e.mode, target: e.target };
  if (e.type === 'file') {
    const c = { type: 'file', mode: e.mode, data: e.data };
    if (e.link !== undefined) c.link = e.link;
    return c;
  }
  return { type: e.type, mode: e.mode };
}

function cloneSnapshot(map) {
  const out = new Map();
  for (const [p, e] of map) out.set(p, cloneEntry(e));
  return out;
}

function bytesEqual(a, b) {
  if (a === b) return true;
  a = a || new Uint8Array(0); b = b || new Uint8Array(0);
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function entEqual(a, b) {
  if (!a || !b) return a === b;
  if (a.type !== b.type || a.mode !== b.mode) return false;
  if (a.type === 'symlink') return a.target === b.target;
  if (a.type === 'file') return (a.link || null) === (b.link || null) && bytesEqual(a.data, b.data);
  return true;
}

function normalizeLinks(map) {
  const dangling = new Map();
  for (const [p, e] of map) {
    if (e.type !== 'file' || !e.link) continue;
    if (!map.has(e.link)) {
      if (!dangling.has(e.link)) dangling.set(e.link, []);
      dangling.get(e.link).push(p);
    }
  }
  for (const [, paths] of dangling) {
    const root = paths[0];
    delete map.get(root).link;
    for (let i = 1; i < paths.length; i++) map.get(paths[i]).link = root;
  }
  for (const [, e] of map) {
    if (e.type !== 'file' || !e.link) continue;
    let t = e.link, steps = 0;
    while (map.has(t) && map.get(t).type === 'file' && map.get(t).link && steps++ < 64) t = map.get(t).link;
    if (!map.has(t)) delete e.link; else e.link = t;
  }
}

// Полный снимок из tar-сессии (session.save() пишет только отличия от
// системного шаблона), наложенный на снимок шаблона.
function snapshotFromTar(bytes, template) {
  const map = cloneSnapshot(template || new Map());
  const VF = globalThis.VosFS;
  const entries = VF ? VF.parseTar(bytes) : [];
  const links = [];
  let gone = [];
  for (const e of entries) {
    const name = String(e.name || '');
    if (name === '.vos/state.json') {
      try { gone = JSON.parse(new TextDecoder().decode(e.data || new Uint8Array(0))).gone || []; } catch (err) { gone = []; }
      continue;
    }
    if (name.startsWith('.vos/code/')) continue;
    const p = '/' + name.replace(/^\/+/, '');
    if (session && session._isUnsaved && session._isUnsaved(p)) continue;
    const mode = (e.mode || 0) & 0o7777;
    if (e.type === '5') map.set(p, { type: 'dir', mode: mode });
    else if (e.type === '2') map.set(p, { type: 'symlink', mode: mode, target: String(e.linkname || '') });
    else if (e.type === '0' || e.type === '7') {
      // parseTar уже отдаёт свой Uint8Array: второй копии байтов не нужно.
      map.set(p, { type: 'file', mode: mode, data: e.data || new Uint8Array(0) });
    } else if (e.type === '1') {
      links.push({ path: p, mode: mode, target: '/' + String(e.linkname || '').replace(/^\/+/, '') });
    }
  }
  for (const h of links) {
    let t = h.target;
    for (let k = 0; k < 64; k++) {
      const te = map.get(t);
      if (!te || te.type !== 'file' || !te.link || te.link === t) break;
      t = te.link;
    }
    const te = map.get(t);
    if (te && te.type === 'file') map.set(h.path, { type: 'file', mode: h.mode, data: te.data, link: t });
    else map.set(h.path, { type: 'file', mode: h.mode, data: new Uint8Array(0), link: t });
  }
  for (const p0 of gone) {
    const p = '/' + String(p0).replace(/^\/+/, '');
    if (p !== '/') map.delete(p);
  }
  normalizeLinks(map);
  return map;
}

// Трёхстороннее слияние: всё, что изменила только одна сторона, берётся у
// неё; изменённое обеими сторонами остаётся своим, а чужой вариант кладётся
// рядом под именем *.conflict, чтобы ничего не пропало молча.
function mergeSnapshots(base, ours, theirs) {
  const merged = new Map();
  const keys = new Set();
  for (const p of base.keys()) keys.add(p);
  for (const p of ours.keys()) keys.add(p);
  for (const p of theirs.keys()) keys.add(p);
  const conflicts = [];
  let fromTheirs = false;
  for (const p of keys) {
    const b = base.get(p), o = ours.get(p), t = theirs.get(p);
    if (entEqual(o, t)) {
      if (o) merged.set(p, cloneEntry(o));
    } else if (entEqual(o, b)) {
      if (t) merged.set(p, cloneEntry(t));
      if (!entEqual(t, b)) fromTheirs = true;
    } else if (entEqual(t, b)) {
      if (o) merged.set(p, cloneEntry(o));
    } else {
      if (o) merged.set(p, cloneEntry(o));
      conflicts.push(p);
      if (!entEqual(t, o)) fromTheirs = true;
    }
  }
  const used = new Set();
  for (const p of merged.keys()) used.add(p);
  for (const p of ours.keys()) used.add(p);
  for (const p of theirs.keys()) used.add(p);
  const copies = [];
  for (const p of conflicts.sort()) {
    const o = ours.get(p), t = theirs.get(p);
    if (!t || entEqual(o, t) || t.type === 'dir') continue;
    let c = p + '.conflict', n = 2;
    while (used.has(c)) c = p + '.conflict-' + (n++);
    used.add(c);
    merged.set(c, cloneEntry(t));
    copies.push({ path: p, copy: c });
  }
  return { merged: merged, conflicts: conflicts.sort(), copies: copies, fromTheirs: fromTheirs };
}

function diffSnapshotPaths(a, b) {
  const out = new Set();
  for (const [p, e] of a) if (!b.has(p) || !entEqual(e, b.get(p))) out.add(p);
  for (const p of b.keys()) if (!a.has(p)) out.add(p);
  return out;
}

function rollbackMergeSnapshot(pre, merged, touched) {
  if (!touched || !touched.size) return;
  const cur = fileSnapshot();
  const target = cloneSnapshot(cur);
  let any = false;
  for (const p of touched) {
    // If a fresh edit happened on top of the merge, keep the fresh edit.
    if (!entEqual(cur.get(p), merged.get(p))) continue;
    const old = pre.get(p);
    if (old) {
      if (!entEqual(cur.get(p), old)) { target.set(p, cloneEntry(old)); any = true; }
    } else if (target.has(p)) {
      target.delete(p); any = true;
    }
  }
  if (any) applySnapshot(cur, target);
}

function applySnapshot(ours, target) {
  const f = session.fs, VF = globalThis.VosFS;
  const prevQuiet = f._quietRevision;
  f._quietRevision = true;
  try {
    const missing = [];
    for (const p of ours.keys()) {
      if (!target.has(p)) missing.push(p);
    }
    // Сначала файлы и ссылки, потом каталоги от самых глубоких: иначе
    // родительский каталог ещё видит удаляемых детей и остаётся.
    missing.sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
    for (const p of missing) {
      const e = f.entries.get(p);
      if (!e) continue;
      if (e.type === 'dir') {
        const hasChild = [...f.entries.keys()].some((q) => q.startsWith(p + '/'));
        if (!hasChild) f.entries.delete(p);
      } else {
        f.entries.delete(p);
      }
    }
    const dirs = [], files = [], links = [];
    for (const [p, e] of target) {
      const cur = ours.get(p);
      if (cur && entEqual(cur, e) && f.entries.has(p)) continue;
      if (e.type === 'dir') dirs.push([p, e]);
      else if (e.type === 'symlink') files.push([p, e]);
      else if (e.type === 'file') {
        if (e.link && target.has(e.link)) links.push([p, e]);
        else files.push([p, e]);
      }
    }
    dirs.sort((a, b) => a[0].split('/').length - b[0].split('/').length);
    for (const [p, e] of dirs) {
      const cur = f.entries.get(p);
      if (cur && cur.type !== 'dir') f.entries.delete(p);
      if (!f.entries.has(p)) f.mkdirp(p);
      const ent = f.entries.get(p);
      if (ent) ent.mode = VF.S_IFDIR | e.mode;
    }
    files.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [p, e] of files) {
      if (f.entries.has(p)) {
        const cur = f.entries.get(p);
        if (cur.type === 'dir' && [...f.entries.keys()].some((q) => q.startsWith(p + '/'))) continue;
        f.entries.delete(p);
      }
      f.mkdirp(VF.dirname(p));
      if (e.type === 'symlink') {
        f.symlink(e.target, p);
        const ent = f.entries.get(p);
        if (ent) ent.mode = VF.S_IFLNK | e.mode;
      } else {
        f.putDirect(p, Uint8Array.from(e.data || new Uint8Array(0)), e.mode);
      }
    }
    links.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [p, e] of links) {
      let t = e.link, k = 0;
      while (target.has(t) && target.get(t).type === 'file' && target.get(t).link && target.get(t).link !== t && k++ < 64)
        t = target.get(t).link;
      if (!f.entries.has(t) || f.entries.get(t).type !== 'file') {
        const te = target.get(e.link) || e;
        f.mkdirp(VF.dirname(p));
        f.putDirect(p, Uint8Array.from((te && te.data) || new Uint8Array(0)), e.mode);
        continue;
      }
      if (f.entries.has(p)) f.entries.delete(p);
      f.mkdirp(VF.dirname(p));
      try {
        f.link(t, p);
        const ent = f.entries.get(p);
        if (ent && (ent.mode & 0o7777) !== e.mode) ent.mode = VF.S_IFREG | e.mode;
      } catch (err) {
        f.putDirect(p, Uint8Array.from(e.data || new Uint8Array(0)), e.mode);
      }
    }
  } finally {
    f._quietRevision = prevQuiet;
    if (!prevQuiet) f.touch();
  }
}

function snapshotsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [p, e] of a) {
    if (!b.has(p) || !entEqual(e, b.get(p))) return false;
  }
  return true;
}

// Подтянуть изменения другой вкладки из хранилища перед новой операцией.
// Вызывается только под блокировкой сессии (не под работающей командой).
// После подтягивания общим предком становится снимок хранилища, который уже
// виден вкладке: её дальнейшая правка или удаление — обычные, без ложного
// конфликта.  Конфликт остаётся только для настоящей гонки, когда свои
// несохранённые изменения были сделаны до прихода чужой записи.
async function syncFromStore() {
  if (!store || !session) return false;
  let rec;
  try { rec = await store.getRecord(storeName); } catch (e) { return false; }
  if (!rec) return false;
  if (storeRecordRev && rec.rev === storeRecordRev) return false;
  const theirs = snapshotFromTar(rec.data, templateSnap);
  const ours = fileSnapshot();
  const base = storeBaseSnap || cloneSnapshot(theirs);
  const mr = mergeSnapshots(base, ours, theirs);
  for (const p of mr.merged.keys()) {
    if (!ours.has(p) && isConflictFile(p)) pendingPulledConflicts.push(p);
  }
  applySnapshot(ours, mr.merged);
  storeRecordRev = rec.rev;
  storeBaseSnap = cloneSnapshot(theirs);
  if (mr.fromTheirs) pendingMerged = true;
  queueConflicts(mr);
  // Если своих несохранённых изменений нет, локальное состояние теперь равно
  // хранилищу: повторный save после read-only команды не нужен.
  if (snapshotsEqual(mr.merged, theirs)) lastSavedRevision = stateRevisionNow();
  return true;
}

function queueConflicts(mr) {
  if (!mr) return;
  if (mr.conflicts && mr.conflicts.length) pendingConflicts.push.apply(pendingConflicts, mr.conflicts);
  if (mr.copies && mr.copies.length) pendingCopies.push.apply(pendingCopies, mr.copies);
}

function isConflictFile(p) {
  const b = String(p).slice(String(p).lastIndexOf('/') + 1);
  return /\.conflict(?:-\d+)?$/.test(b);
}

function shortPath(p) {
  const s = String(p);
  if (s === HOME) return '.';
  return s.startsWith(HOME + '/') ? s.slice(HOME.length + 1) : s.replace(/^\/+/, '');
}

// Отдать имена конфликтов, найденных при подтягивании из хранилища, в ответе
// той операции, которая это подтягивание вызвала (cmd/write/read/ls/save...).
// Сюда же попадают уже готовые *.conflict, пришедшие из другой вкладки: её
// конфликт — это тоже появившийся при подтягивании файл.
function attachPendingConflicts(r) {
  const hasPending = pendingMerged || pendingConflicts.length ||
    pendingCopies.length || pendingPulledConflicts.length;
  if (hasPending) {
    r.merged = true;
    pendingMerged = false;
    if (pendingConflicts.length || pendingCopies.length) {
      const mr = { conflicts: pendingConflicts, copies: pendingCopies };
      pendingConflicts = []; pendingCopies = [];
      r.conflicts = (r.conflicts || []).concat(mr.conflicts);
      r.conflictCopies = (r.conflictCopies || []).concat(mr.copies);
      const names = conflictNames(mr);
      r.conflictFiles = [...new Set((r.conflictFiles || []).concat(names))];
    }
    if (pendingPulledConflicts.length) {
      const names = pendingPulledConflicts.map(shortPath);
      pendingPulledConflicts = [];
      r.conflictFiles = [...new Set((r.conflictFiles || []).concat(names))];
    }
  }
  if (r.merged === undefined) r.merged = false;
  return r;
}

function conflictNames(mr) {
  const out = [];
  for (const p of mr.conflicts) out.push(shortPath(p));
  for (const c of mr.copies) out.push(shortPath(c.copy));
  return out;
}

// Упаковать сессию и вернуть снимок и ревизию ровно того состояния,
// которое попало в bytes.  Если состояние не менялось во время session.save(),
// это снимок до save и его ревизия.  Если состояние менялось на каждой попытке,
// последние bytes восстанавливаются из tar (снимок точный), а ревизия берётся
// до последней упаковки: она не новее bytes, поэтому следующая запись не
// пропустится.
async function packageSessionExact() {
  let bytes = null, rev = null, snap = null;
  for (let i = 0; i < 5; i++) {
    const a = stateRevisionNow();
    const s = fileSnapshot();
    bytes = await session.save();
    const b = stateRevisionNow();
    if (a === b) { rev = b; snap = s; break; }
    if (i === 4) {
      const a2 = stateRevisionNow();
      bytes = await session.save();
      rev = a2;
      snap = snapshotFromTar(bytes, templateSnap);
    }
  }
  return { bytes: bytes, rev: rev, snap: snap };
}

async function saveStoreSession(includeData, force) {
  const revNow = stateRevisionNow();
  if (!force && revNow !== null && revNow === lastSavedRevision) {
    if (includeData) {
      const rec = await store.getRecord(storeName);
      if (rec) return { saved: false, unchanged: true, data: rec.data, merged: false, conflicts: [], conflictFiles: [] };
      // записи ещё нет — первый явный save создаст её
    } else {
      return { saved: false, unchanged: true, merged: false };
    }
  }
  for (let attempt = 0; attempt < 32; attempt++) {
    const rec = await store.getRecord(storeName);
    const theirs = rec ? snapshotFromTar(rec.data, templateSnap)
      : cloneSnapshot(templateSnap || new Map());
    const ours = fileSnapshot();
    const base = storeBaseSnap || cloneSnapshot(theirs);
    const mr = mergeSnapshots(base, ours, theirs);
    const touched = diffSnapshotPaths(ours, mr.merged);
    applySnapshot(ours, mr.merged);
    const packed = await packageSessionExact();
    try {
      const out = await store.putRecord(storeName, packed.bytes, rec ? rec.rev : null, {});
      storeRecordRev = out.rev;
      storeBaseSnap = cloneSnapshot(packed.snap);
      lastSavedRevision = packed.rev;
      lastSavedData = null;
      const mergedNow = mr.fromTheirs || pendingMerged;
      pendingMerged = false;
      return {
        saved: true, unchanged: false, data: packed.bytes, merged: mergedNow,
        conflicts: mr.conflicts, conflictCopies: mr.copies,
        conflictFiles: conflictNames(mr)
      };
    } catch (e) {
      // Откатываем только то, что внесло слияние: свежие правки, сделанные пока
      // шли session.save()/putRecord(), должны остаться.  Это и при ECONFLICT,
      // и при ошибке записи (квота и т.п.).
      rollbackMergeSnapshot(ours, mr.merged, touched);
      if (e && e.code === 'ECONFLICT' && attempt < 31) continue;
      throw e;
    }
  }
  throw storeErrorResult(new Error('save: too many concurrent writes'));
}

// Сессия снимается после команды, ячейки, tvp и write только когда состояние
// изменилось.  С init{store} она пишется во внешний IndexedDB (store_idb.js)
// ДО ответа done: если воркер потом убьют, сессия останется снаружи.  Без
// store ничего не упаковывается до явного запроса save.
async function persistIfChanged() {
  if (!session) return { saved: false, unchanged: true };
  if (store) {
    try {
      return await saveStoreSession(false, false);
    } catch (e) {
      return storeErrorResult(e);
    }
  }
  return { saved: false, unchanged: true };
}

async function persistDone(r) {
  const pr = await persistIfChanged();
  if (pr && pr.storeError) { r.storeError = pr.storeError; r.persistError = pr.persistError; r.saved = false; }
  else if (pr) {
    r.saved = !!pr.saved;
    if (pr.merged !== undefined) r.merged = !!pr.merged;
    if (pr.conflicts && pr.conflicts.length) r.conflicts = pr.conflicts;
    if (pr.conflictCopies && pr.conflictCopies.length) r.conflictCopies = pr.conflictCopies;
    if (pr.conflictFiles && pr.conflictFiles.length) r.conflictFiles = pr.conflictFiles;
  }
  attachPendingConflicts(r);
  return r;
}

// События out для запроса: короткие команды получают их сразу после done
// (старый клиент, который ищет ответ по id, не примет out за done), а долгие
// начинают получать вывод по ходу после OUT_FLUSH_MS.
function outStream(req) {
  const s = {
    req: req, items: [], timer: null,
    push: function (fd, text) {
      if (!text) return;
      s.items.push({ fd: fd, text: text });
      if (s.timer === null) s.timer = setTimeout(function () { s.flush(); }, OUT_FLUSH_MS);
    },
    flush: function () {
      if (s.timer !== null) { clearTimeout(s.timer); s.timer = null; }
      const items = s.items; s.items = [];
      for (const it of items) postMessage({ k: 'out', id: s.req, fd: it.fd, text: it.text });
    },
    finish: function () {
      if (s.timer !== null) { clearTimeout(s.timer); s.timer = null; }
      if (s.items.length) setTimeout(function () { s.flush(); }, 0);
    }
  };
  return s;
}

function errText(e) { return String((e && e.message) || e || ''); }
function normBase(b) { b = String(b || ''); return b && !b.endsWith('/') ? b + '/' : b; }

async function loadScript(candidates) {
  let last = null;
  for (let i = 0; i < candidates.length; i++) {
    const url = /^(?:[a-z]+:)?\//i.test(candidates[i]) ? candidates[i] : base + candidates[i];
    try {
      importScripts(url);
      return true;
    } catch (e) {
      last = e;
      // Классический importScripts кладёт top-level const/class в общую
      // глобальную область, и wasmcore.js спорит с wasmproc.js за Scheduler.
      // Если importScripts не смог, пробуем выполнить текст в своей функции
      // (в собранном воркере ядро уже встроено и сюда не доходит).
      // <legacy-loader-begin>
      try {
        const r = await fetch(url);
        if (!r || r.ok === false) throw new Error('HTTP ' + (r && r.status));
        let src = await r.text();
        if (src.startsWith('#!')) src = src.slice(src.indexOf('\n') + 1);
        (new Function(src + '\n//# sourceURL=' + url))();
        return true;
      } catch (e2) { last = e2; }
      // <legacy-loader-end>
    }
  }
  throw new Error('не удалось загрузить скрипт (' + candidates.join(', ') + '): ' + errText(last));
}

async function loadCore() {
  if (!globalThis.WasmGenProc)
    await loadScript(['wasmproc.js', 'core/wasmproc.js', 'src/wasmproc.js', 'tinycc/tools/wasmproc.js', '../tinycc/tools/wasmproc.js', '../../tinycc/tools/wasmproc.js']);
  if (!globalThis.WasmGenCore)
    await loadScript(['wasmcore.js', 'core/wasmcore.js', 'src/wasmcore.js', 'tinycc/tools/wasmcore.js', '../tinycc/tools/wasmcore.js', '../../tinycc/tools/wasmcore.js']);
  if (!globalThis.WasmGenTerm)
    await loadScript(['wasmterm.js', 'core/wasmterm.js', 'src/wasmterm.js', 'tinycc/tools/wasmterm.js', '../tinycc/tools/wasmterm.js', '../../tinycc/tools/wasmterm.js']);
  if (!globalThis.VosFS)
    await loadScript(['vosfs.js', 'src/vosfs.js', 'core/vosfs.js', 'vos/js/src/vosfs.js', '../vos/js/src/vosfs.js', '../../vos/js/src/vosfs.js']);
  if (!globalThis.VosJS)
    await loadScript(['vosjs.js', 'src/vosjs.js', 'core/vosjs.js', 'vos/js/src/vosjs.js', '../vos/js/src/vosjs.js', '../../vos/js/src/vosjs.js']);
  if (!globalThis.VosStore)
    await loadScript(['store_idb.js', 'src/store_idb.js', 'core/store_idb.js', 'vos/js/src/store_idb.js', '../vos/js/src/store_idb.js', '../../vos/js/src/store_idb.js']);
  if (!globalThis.VosPyodideHome)
    await loadScript(['pyodide_home.js', 'src/pyodide_home.js', 'core/pyodide_home.js', 'vos/js/src/pyodide_home.js', '../vos/js/src/pyodide_home.js', '../../vos/js/src/pyodide_home.js']);
  if (!globalThis.VosWasmMat && !globalThis.__VOS_WASMMAT_B64)
    await loadScript(['wasmmat_wasm.js', 'src/wasmmat_wasm.js', 'vos/js/src/wasmmat_wasm.js', '../vos/js/src/wasmmat_wasm.js']);
}

async function fetchFirst(paths) {
  for (let i = 0; i < paths.length; i++) {
    try {
      const r = await fetch(base + paths[i]);
      if (r && r.ok === false) continue;
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) { /* next candidate */ }
  }
  return null;
}

async function fetchPackage(name, url) {
  if (url) {
    const u = /^(?:[a-z]+:)?\//i.test(url) ? url : base + url;
    try {
      const r = await fetch(u);
      if (r && r.ok !== false) return new Uint8Array(await r.arrayBuffer());
    } catch (e) { /* not found */ }
    return null;
  }
  return fetchFirst([name + '.vwpk', 'packages/' + name + '.vwpk', '../packages/' + name + '.vwpk',
    'vos/js/packages/' + name + '.vwpk', 'js/packages/' + name + '.vwpk']);
}

async function buildMaterializer() {
  if (!globalThis.VosWasmMat) throw new Error('нет VosWasmMat (wasmmat_wasm.js)');
  let mat;
  if (globalThis.__VOS_WASMMAT_B64) {
    mat = globalThis.VosWasmMat.fromBase64(globalThis.__VOS_WASMMAT_B64);
  } else {
    const bytes = await fetchFirst(['wasmmat.wasm', 'bin/wasmmat.wasm', '../bin/wasmmat.wasm',
      'vos/js/bin/wasmmat.wasm', 'js/bin/wasmmat.wasm']);
    if (!bytes) throw new Error('не найден wasmmat.wasm рядом с base');
    mat = globalThis.VosWasmMat.fromBytes(bytes);
  }
  return function (elfBytes, path) { return mat(elfBytes, OPTS); };
}

function toBytes(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v);
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (v === undefined || v === null) return new Uint8Array(0);
  throw new TypeError('ожидались байты (ArrayBuffer, Uint8Array или строка)');
}

function cleanPath(p) {
  const s = String(p === undefined || p === null ? '' : p);
  if (s.split('/').includes('..')) throw new Error('плохой путь: ' + p);
  return s.startsWith('/') ? s : HOME + '/' + s;
}

async function boot(m) {
  base = normBase(m.base);
  runner = m.runner || '';
  maxOut = (m.maxOut === undefined || m.maxOut === null) ? DEFAULT_MAX_OUT : Number(m.maxOut);
  if (!Number.isFinite(maxOut) || maxOut < 0) throw new Error('maxOut must be a non-negative number');
  maxOut = Math.floor(maxOut);
  await loadCore();

  const names = m.packages || ['base', 'tinycc', 'sqlite3', 'python3'];
  const urls = Object.assign({}, m.packageUrls || {});
  if (m.python3) urls.python3 = m.python3;
  const got = await Promise.all(names.map(async (n) => [n, await fetchPackage(n, urls[n])]));
  const pkgs = [];
  loadedPackages = new Set();
  for (const [n, b] of got) if (b) { pkgs.push(b); loadedPackages.add(n); }
  if (!loadedPackages.has('base')) throw new Error('не найден base.vwpk по адресу ' + base);

  const materialize = await buildMaterializer();
  sys = await globalThis.VosJS.boot(pkgs, { materialize: materialize });
  session = sys.session();
  // Служебные файлы ядра (/home/.tos: cells.py, runner, doc.md, result.json)
  // не входят в сохраняемую сессию и не меняют её ревизию.
  session.unsaved = [KDIR];
  session.fs.unsaved = [KDIR];
  store = null; storeName = ''; lastSavedRevision = null; lastSavedData = null;
  templateSnap = fileSnapshot();
  storeBaseSnap = null; storeRecordRev = null; pendingMerged = false;
  pendingConflicts = []; pendingCopies = []; pendingPulledConflicts = [];
  let storeLoaded = false;
  if (m.store !== undefined && m.store !== null && String(m.store) !== '') {
    if (!globalThis.VosStore) throw new Error('нет VosStore (store_idb.js)');
    storeName = String(m.store);
    store = await globalThis.VosStore.open({});
    const rec = await store.getRecord(storeName);
    if (rec) {
      await session.load(rec.data);
      storeRecordRev = rec.rev;
      storeLoaded = true;
    }
    storeBaseSnap = fileSnapshot();
    lastSavedRevision = stateRevisionNow();
  }
  let applets = sys.programs.size;
  try {
    const basePair = got.find(([n]) => n === 'base');
    if (basePair) {
      const pkg = await globalThis.VosFS.readPackage(basePair[1]);
      const links = (pkg.info && pkg.info.links) || {};
      const n = Object.keys(links).filter((k) => String(links[k] || '').endsWith('/busybox')).length;
      if (n) applets = n;
    }
  } catch (e) {}
  postMessage({ k: 'ready', applets: applets, store: storeName || null, storeLoaded: storeLoaded });
}

// ---- одна команда -------------------------------------------------------
async function cmd(line, req, cwd) {
  const outParts = [], errParts = [];
  let outN = 0, errN = 0, cut = false;
  const decOut = new TextDecoder(), decErr = new TextDecoder();
  const stream = outStream(req);
  const sink = (fd, bytes) => {
    if (!bytes || !bytes.length) return;
    const isErr = fd === 2;
    const n = isErr ? errN : outN;
    if (n < maxOut) {
      const take = Math.min(bytes.length, maxOut - n);
      const kept = bytes.slice(0, take);
      (isErr ? errParts : outParts).push(kept);
      const text = (isErr ? decErr : decOut).decode(kept, { stream: take === bytes.length });
      if (text) stream.push(fd, text);
    }
    if (n + bytes.length > maxOut) cut = true;
    if (isErr) errN += bytes.length; else outN += bytes.length;
  };
  const oldCwd = session.cwd;
  if (cwd !== undefined && cwd !== null) session.cwd = String(cwd);
  const t0 = Date.now();
  let r;
  try {
    r = await session.run(String(line), {
      before: syncFromStore,
      onOutput: function (bytes, stream) { sink(stream === 'stderr' ? 2 : 1, bytes); }
    });
  } finally {
    if (cwd !== undefined && cwd !== null) session.cwd = oldCwd;
  }
  const join = (parts) => {
    let n = 0;
    for (const p of parts) n += p.length;
    const all = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return new TextDecoder().decode(all);
  };
  stream.finish();
  const res = { out: join(outParts), err: join(errParts), code: r.code, ms: Date.now() - t0, cut: cut };
  await persistDone(res);
  return res;
}

// ---- ядро Python для ячеек и ТВП ---------------------------------------
// Протокол ядра повторяет cells.py из TamperOS tos3: JSON-строка {id, code}
// на входе, JSON-строки {id, stream, text} и {id, done, value} на выходе.
const CELLS = String.raw`"""A long-lived python3 for vos.js without a screen: one JSON line in, JSON lines out.

in:   {"id": 1, "code": "x = 5\nx + 1"}
out:  {"id": 1, "stream": "stdout" | "stderr", "text": "..."}   while the cell runs
      {"id": 1, "done": "ok" | "error" | "interrupted", "value": "6"}
Start it with 'stty -echo -icanon; python3 -u cells.py'; the byte 0x03 interrupts a cell.
"""
import ast, builtins, io, json, os, subprocess, sys, traceback

out = os.fdopen(os.dup(1), "w", encoding="utf-8")
space = {"__name__": "__main__", "__builtins__": builtins}
current = None


def emit(**m):
    out.write(json.dumps({"id": current, **m}) + "\n")
    out.flush()


class Stream(io.TextIOBase):
    def __init__(self, name): self.name = name
    def writable(self): return True
    def write(self, s):
        if s: emit(stream=self.name, text=s)
        return len(s)


def sh(cmd, input=None):
    """sh and tcc see the same files; their output goes to the streams of the cell."""
    r = subprocess.run(cmd, shell=True, input=input, stdin=None if input else subprocess.DEVNULL,
                       capture_output=True, text=True)
    sys.stdout.write(r.stdout); sys.stderr.write(r.stderr)
    return r.returncode


def run(code):
    tree = ast.parse(code, "<cell>")
    last = ast.Expression(tree.body.pop().value) if tree.body and isinstance(tree.body[-1], ast.Expr) else None
    exec(compile(tree, "<cell>", "exec"), space)
    return getattr(builtins, "eval")(compile(last, "<cell>", "eval"), space) if last else None


space["sh"] = sh
sys.stdout, sys.stderr = Stream("stdout"), Stream("stderr")
emit(ready=True)
while True:
    try:
        line = sys.stdin.readline()
        if not line: break
        if not line.strip(): continue
        m = json.loads(line); current = m["id"]
        value = run(m["code"])
        emit(done="ok", value=None if value is None else repr(value))
    except KeyboardInterrupt:
        emit(done="interrupted")
    except SystemExit as e:
        emit(done="ok", value=None)
    except BaseException:
        traceback.print_exc()
        emit(done="error")
    current = None
`;
const TVP_PRELUDE = String.raw`
import sys, json, time, signal, importlib.util, __main__ as _K
_spec = importlib.util.spec_from_file_location("runner_tamperos", "/home/.tos/runner_tamperos.py")
_tvp = importlib.util.module_from_spec(_spec); sys.modules["runner_tamperos"] = _tvp; _spec.loader.exec_module(_tvp)
_TOS = {"until": None, "inside": False}
def _tos_start(t):
    _TOS["until"] = time.monotonic() + float(t); _TOS["inside"] = True
    _K.emit(slot={"t": float(t), "table": str(_tvp._SLOT_INFO["table"]), "n": int(_tvp._SLOT_INFO["n"] or 0)})
def _tos_stop():
    late = _TOS["until"] is not None and time.monotonic() > _TOS["until"]
    _TOS["until"] = None; _TOS["inside"] = False
    _K.emit(slotend=True)
    return late
_tvp.set_timer(_tos_start, _tos_stop)
_tvp_persist = {}
def _tos_sigint(sig, frm):
    if _TOS["inside"]:
        raise KeyboardInterrupt
def _tos_doc_error(doc, e):
    where = ""
    if isinstance(e, SyntaxError):
        try:
            for it in _tvp.parse_doc(doc):
                if it[0] == "def":
                    try:
                        h = it[1][6:].strip() if it[1].startswith("async ") else it[1]
                        compile(("async def " if it[1].startswith("async ") else "def ") + h + ":\n" + "\n".join(it[2]), "<def>", "exec")
                    except SyntaxError as e2:
                        ln = (e2.lineno or 1) - 1
                        txt = (e2.text or (it[2][ln - 1] if 0 < ln <= len(it[2]) else "")).strip()
                        where = " в !def %s, строка %s тела: %s" % (it[1], ln, txt)
                        e = e2
                        break
        except Exception:
            pass
    msg = "%s: %s%s" % (type(e).__name__, getattr(e, "msg", None) or e, where)
    if "await" in msg and "async" in msg:
        msg += " — для await пиши !def async имя(...)"
    return {"summary": "💥 документ не выполнен: " + msg + "\n📊 total: 0/0 — прогон не начался, исправь документ", "results": [], "journal": "", "doc_error": msg}
def _tos_run_tvp(path_in, path_out):
    doc = open(path_in, encoding="utf-8").read()
    old = signal.signal(signal.SIGINT, _tos_sigint)
    try:
        try:
            summary, results, journal = _tvp.run_doc(doc, _tvp_persist)
        except RuntimeError as e:
            r = _tos_doc_error(doc, RuntimeError(str(e).replace("выполняет только машина ТамперОС в браузере", "в машине vos.js не выполнить: в её Python нет asyncio")))
        except Exception as e:
            r = _tos_doc_error(doc, e)
        else:
            r = {"summary": summary, "results": [[t, n, s, shown, ok, why] for (t, n, s, shown, ok, why) in results], "journal": repr(journal)}
    finally:
        signal.signal(signal.SIGINT, old)
        _TOS["until"] = None; _TOS["inside"] = False
    with open(path_out, "w", encoding="utf-8") as f:
        json.dump(r, f, ensure_ascii=False)
    return r["summary"].splitlines()[0] if r["summary"] else ""
`;

function kernStart() {
  if (kern) return kern.ready;
  if (!loadedPackages.has('python3')) return Promise.reject(new Error('для ячеек нужен пакет python3.vwpk'));
  const k = kern = { buf: '', wait: new Map(), ready: null, alive: true, handle: null };
  let readyNow, failNow;
  k.ready = new Promise((res, rej) => { readyNow = res; failNow = rej; });
  k.fail = failNow;
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  k.readyReady = readyNow;
  // cells.py лежит в общей файловой системе; второе ядро после выхода первого
  // может писать его повторно.
  session.write(KDIR + '/cells.py', enc.encode(CELLS)).then(() => {
    if (!kern || kern !== k) return;
    cellSession = sys.session({ fs: session.fs });
    return cellSession.startShell({
      rows: 24, cols: 200,
      onOutput: function (bytes) {
        k.buf += dec.decode(bytes, { stream: true });
        let i;
        while ((i = k.buf.indexOf('\n')) >= 0) {
          const l = k.buf.slice(0, i).replace(/\r$/, '');
          k.buf = k.buf.slice(i + 1);
          const at = l.indexOf('{"id"');
          if (at < 0) continue;
          let m;
          try { m = JSON.parse(l.slice(at)); } catch (e) { continue; }
          if (m.ready) { readyNow(true); continue; }
          const w = k.wait.get(m.id);
          if (!w) continue;
          if (m.slot) {
            k.slot = { seq: ++slotSeq };
            postMessage(Object.assign({ k: 'slot', id: w.req, seq: k.slot.seq }, m.slot));
            continue;
          }
          if (m.slotend) {
            const q = k.slot ? k.slot.seq : 0;
            k.slot = null;
            postMessage({ k: 'slotend', id: w.req, seq: q });
            continue;
          }
          if (m.stream) {
            const fd = m.stream === 'stderr' ? 2 : 1;
            w.push(fd, m.text);
          }
          if (m.done) {
            k.wait.delete(m.id);
            if (w.stream) w.stream.finish();
            w.resolve({ done: m.done, value: m.value, out: w.out.join(''), err: w.err.join(''), cut: w.cut });
          }
        }
      }
    }).then((h) => {
      if (!kern || kern !== k) { try { h.stop(); } catch (e) {} return; }
      k.handle = h;
      h.feed(new TextEncoder().encode('stty -echo -icanon; exec python3 -u ' + KDIR + '/cells.py\n'));
      h.done.then((r) => {
        kernDead('ядро Python вышло с кодом ' + (r && r.code));
      }, (e) => {
        kernDead('ядро Python упало: ' + errText(e));
      });
    }, (e) => {
      if (!kern || kern !== k) return;
      kern = null;
      failNow(e);
    });
  }, (e) => {
    if (!kern || kern !== k) return;
    kern = null;
    failNow(e);
  });
  return k.ready;
}

function kernDead(why) {
  const k = kern;
  if (!k) return;
  kern = null;
  const e = new Error(why);
  try { k.fail(e); } catch (_) {}
  for (const w of k.wait.values()) {
    if (w.stream) w.stream.finish();
    w.resolve({ done: 'error', value: null, out: w.out.join(''), err: w.err.join('') + why + '\n', cut: w.cut });
  }
}

async function cell(code, req) {
  await kernStart();
  const k = kern;
  if (!k) throw new Error('ядро Python не поднялось');
  const id = ++cellSeq;
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    let outN = 0, errN = 0;
    const stream = outStream(req);
    const w = {
      req: req, out: [], err: [], cut: false, resolve: resolve, stream: stream,
      push: function (fd, text) {
        const n = fd === 2 ? errN : outN;
        let emit = text;
        if (n < maxOut) {
          const room = maxOut - n;
          if (emit.length > room) { emit = emit.slice(0, room); w.cut = true; }
          (fd === 2 ? w.err : w.out).push(emit);
          if (emit) stream.push(fd, emit);
        } else {
          w.cut = true;
        }
        const len = text.length;
        if (fd === 2) errN += len; else outN += len;
        if (n + len > maxOut) w.cut = true;
      }
    };
    k.wait.set(id, w);
    k.handle.feed(new TextEncoder().encode(JSON.stringify({ id: id, code: String(code) }) + '\n'));
  });
  return Object.assign(r, { ms: Date.now() - t0 });
}

async function tvp(doc, req) {
  if (!runner) throw new Error('у машины vos.js нет runner_tamperos.py (init без runner)');
  await kernStart();
  const k = kern;
  if (!k) throw new Error('ядро Python не поднялось');
  if (!k.tvp) {
    await session.write(KDIR + '/runner_tamperos.py', new TextEncoder().encode(runner));
    const r0 = await cell(TVP_PRELUDE, req);
    if (r0.done !== 'ok') throw new Error('раннер ТВП не загрузился: ' + (r0.err || r0.done));
    k.tvp = true;
  }
  await session.write(KDIR + '/doc.md', new TextEncoder().encode(String(doc)));
  try { await session.remove(KDIR + '/result.json'); } catch (e) {}
  const r = await cell("_tos_run_tvp('/home/.tos/doc.md', '/home/.tos/result.json')", req);
  let res = null;
  try {
    const bytes = await session.read(KDIR + '/result.json');
    res = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {}
  if (!res) throw new Error('прогон не дал результата: ' + (r.done === 'interrupted' ? 'прерван' : (r.err || r.done)).trim().split('\n').slice(-3).join(' | '));
  return Object.assign(res, { ms: r.ms });
}

async function stopAll() {
  if (kern) {
    const k = kern;
    kern = null;
    try { if (k.handle) k.handle.stop(); } catch (e) {}
    try { k.fail(new Error('stopped')); } catch (_) {}
    for (const w of k.wait.values()) {
      if (w.stream) w.stream.finish();
      w.resolve({ done: 'interrupted', value: null, out: w.out.join(''), err: w.err.join(''), cut: w.cut });
    }
  }
  try { if (cellSession) cellSession.stop(); } catch (e) {}
  cellSession = null;
  try { if (session) session.stop(); } catch (e) {}
  return { stopped: true };
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.k === 'init') {
    ready = boot(m).catch((err) => {
      postMessage({ k: 'bootfail', error: errText(err) });
    });
    return;
  }
  try {
    await ready;
    if (!session) throw new Error('машина не поднята');
    let r;
    if (m.k === 'cmd') r = await cmd(m.line, m.id, m.cwd);
    else if (m.k === 'cell') r = await persistDone(await cell(m.code, m.id));
    else if (m.k === 'tvp') r = await persistDone(await tvp(m.doc, m.id));
    else if (m.k === 'intr') {
      const k = kern;
      const busy = k && [...k.wait.values()];
      const hit = !!(k && (m.slot ? k.slot && k.slot.seq === m.slot : m.req ? busy.some((w) => w.req === m.req) : busy.length > 0));
      if (hit && k.handle) k.handle.feed(new Uint8Array([3]));
      r = { hit: hit };
    }
    else if (m.k === 'write') {
      const p = cleanPath(m.path);
      await session.write(p, toBytes(m.data !== undefined ? m.data : ''), { before: syncFromStore });
      r = await persistDone({ path: p });
    }
    else if (m.k === 'read') {
      const p = cleanPath(m.path);
      const data = await session.read(p, { before: syncFromStore });
      r = { path: p, text: new TextDecoder().decode(data) };
      attachPendingConflicts(r);
    }
    else if (m.k === 'ls') {
      const p = cleanPath(m.path === undefined ? HOME : m.path);
      const files = await session.withLock(async () => {
        await syncFromStore();
        return session.fs.readdir(p).map((x) => (x.isDirectory() ? x.name + '/' : x.name));
      });
      r = { path: p, files: files };
      attachPendingConflicts(r);
    }
    else if (m.k === 'save') {
      const rev = stateRevisionNow();
      if (store) {
        try {
          const sr = await saveStoreSession(true, false);
          r = { data: sr.data, unchanged: !!sr.unchanged };
          if (sr.merged !== undefined) r.merged = !!sr.merged;
          if (sr.conflicts) r.conflicts = sr.conflicts;
          if (sr.conflictCopies && sr.conflictCopies.length) r.conflictCopies = sr.conflictCopies;
          if (sr.conflictFiles && sr.conflictFiles.length) r.conflictFiles = sr.conflictFiles;
        } catch (e) {
          let data = null;
          try { data = await session.save(); } catch (e2) {}
          r = Object.assign({ data: data, unchanged: false }, storeErrorResult(e));
        }
      } else if (rev !== null && rev === lastSavedRevision && lastSavedData) {
        r = { data: lastSavedData, unchanged: true };
      } else {
        const packed = await packageSessionExact();
        lastSavedRevision = packed.rev;
        lastSavedData = packed.bytes;
        r = { data: packed.bytes, unchanged: false };
      }
      attachPendingConflicts(r);
    }
    else if (m.k === 'load') {
      let bytes = toBytes(m.data);
      if (!bytes.length) {
        if (store) {
          const rec = await store.getRecord(storeName);
          if (!rec) throw new Error("load: session '" + storeName + "' not found");
          bytes = rec.data;
          storeRecordRev = rec.rev;
        } else {
          if (!lastSavedData) throw new Error('load: нет данных и нет сохранённой сессии');
          bytes = lastSavedData;
        }
      }
      if (bytes.length) {
        await session.load(bytes);
        lastSavedData = store ? null : bytes;
        if (store) {
          try {
            // Пакет и его снимок/ревизия — ровно записанные bytes; ожидание
            // IndexedDB не смешивает в общий предок чужие свежие записи.
            const packed = await packageSessionExact();
            const rec = await store.getRecord(storeName);
            const out = await store.putRecord(storeName, packed.bytes, rec ? rec.rev : null, { force: true });
            storeRecordRev = out.rev;
            storeBaseSnap = cloneSnapshot(packed.snap);
            lastSavedRevision = packed.rev;
            r = { loaded: true };
          } catch (e) {
            r = Object.assign({ loaded: true }, storeErrorResult(e));
          }
        } else {
          lastSavedRevision = stateRevisionNow();
          r = { loaded: true };
        }
      }
    }
    else if (m.k === 'importHome') {
      if (!globalThis.VosPyodideHome) throw new Error('нет VosPyodideHome (pyodide_home.js)');
      const rep = await globalThis.VosPyodideHome.importHome({ fs: session.fs },
        { indexedDB: globalThis.indexedDB, target: m.path || HOME });
      const res = { imported: rep.imported, skipped: rep.skipped, wal: rep.wal,
        walFiles: rep.walFiles, exists: rep.exists };
      r = await persistDone(res);
      r.importedCount = rep.imported.length;
      r.skippedCount = rep.skipped.length;
    }
    else if (m.k === 'stop') {
      r = await stopAll();
    }
    else throw new Error('неизвестная команда ' + m.k);
    postMessage(Object.assign({ k: 'done', id: m.id }, r));
  } catch (err) {
    postMessage({ k: 'fail', id: m.id, error: errText(err) });
  }
};
