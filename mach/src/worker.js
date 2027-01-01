// worker.js — браузерный воркер vos.js: тонкий postMessage поверх VosJS.
// Только стандартный JS браузера (importScripts, postMessage); глобалов node нет.
// Протокол: {id, method, params} -> {id, ok, result} | {id, ok:false, error},
// плюс события без id: {event:'output', id, stream, data}.
//
// Ядро (wasmproc/wasmcore/wasmterm/vosfs/vosjs) лежит в tinycc/tools и vos/js/src;
// при сборке в один файл эти importScripts заменяются на вставку текстов.

var CORE = (typeof self !== 'undefined' && self.__VOS_CORE_PATHS) || [
  '../../../tinycc/tools/wasmproc.js',
  '../../../tinycc/tools/wasmcore.js',
  '../../../tinycc/tools/wasmterm.js',
  '../src/vosfs.js',
  '../src/vosjs.js',
  '../src/store_idb.js'
];
if (!(typeof self !== 'undefined' && self.__VOS_CORE_EMBEDDED)) {
  for (var i = 0; i < CORE.length; i++) importScripts(CORE[i]);
}

var sys = null;
var session = null;
var shell = null;
var shellId = null;
var _shellSeq = 0;
var _store = null;
var _storeKey = '';
var _pkgStore = null;
var _encoder = new TextEncoder();
var _decoder = new TextDecoder();
var _bootPackageBytes = {};
// Wheel -> .vwpk inside the wasm Python: unpack a .whl into
// /usr/lib/python3.12/site-packages and compile every .py once to an
// unchecked-hash .pyc (the CPython 3.12 in python3.vwpk does it itself).
var WHEEL_SCRIPT = [
  "import sys, zipfile, os, re, json",
  "import importlib._bootstrap_external as ext",
  "import _imp",
  "wheel, out, nameout = sys.argv[1], sys.argv[2], sys.argv[3]",
  "SITE = 'usr/lib/python3.12/site-packages'",
  "with zipfile.ZipFile(wheel) as z:",
  "    raw = {}",
  "    for zi in z.infolist():",
  "        if zi.is_dir(): continue",
  "        n = zi.filename.replace('\\\\', '/')",
  "        if n.startswith('/') or '..' in n.split('/'):",
  "            raise SystemExit('unsafe path in wheel: ' + n)",
  "        raw[n] = z.read(zi)",
  "name = version = None",
  "for n in sorted(raw):",
  "    if n.endswith('.dist-info/METADATA'):",
  "        for line in raw[n].decode('utf-8', 'replace').splitlines():",
  "            if line.startswith('Name: ') and name is None: name = line[6:].strip()",
  "            elif line.startswith('Version: ') and version is None: version = line[9:].strip()",
  "        break",
  "if not name or not version:",
  "    base = os.path.basename(wheel)",
  "    if base.endswith('.whl'): base = base[:-4]",
  "    bits = base.split('-')",
  "    if not name: name = bits[0] if bits else 'wheel'",
  "    if not version: version = bits[1] if len(bits) > 1 else '0'",
  "name = (re.sub(r'[^A-Za-z0-9_.-]+', '_', name).strip('._-') or 'wheel').lower()",
  "files = {}",
  "for n, data in raw.items():",
  "    parts = n.split('/')",
  "    if parts[0].endswith('.data'):",
  "        if len(parts) < 3: continue",
  "        cat, rest = parts[1], '/'.join(parts[2:])",
  "        if cat in ('purelib', 'platlib'): dest = SITE + '/' + rest",
  "        elif cat == 'scripts': dest = 'usr/bin/' + rest",
  "        elif cat == 'headers': dest = 'usr/include/python3.12/' + rest",
  "        elif cat == 'data': dest = rest",
  "        else: continue",
  "    else:",
  "        dest = SITE + '/' + n",
  "    if dest.endswith(('.so', '.pyd')):",
  "        raise SystemExit('native extension in wheel is not supported in wasm32: ' + dest)",
  "    files[dest] = data",
  "for dest, data in list(files.items()):",
  "    if not (dest.startswith(SITE + '/') and dest.endswith('.py')): continue",
  "    rel = dest[len(SITE) + 1:]",
  "    code = compile(data, '/' + dest, 'exec', dont_inherit=True, optimize=0)",
  "    pyc = ext._code_to_hash_pyc(code, _imp.source_hash(ext._RAW_MAGIC_NUMBER, data), False)",
  "    head, tail = os.path.split(rel)",
  "    pyc_rel = (head + '/' if head else '') + '__pycache__/' + tail[:-3] + '.cpython-312.pyc'",
  "    files[SITE + '/' + pyc_rel] = pyc",
  "info = {'format': 'vos-wasm-package', 'name': name, 'version': version,",
  "        'about': 'Python wheel', 'programs': {}, 'links': {}}",
  "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:",
  "    z.writestr('package.json', json.dumps(info, indent=1))",
  "    for rel in sorted(files): z.writestr('files/' + rel, files[rel])",
  "with open(nameout, 'w') as f: f.write(name + '\\n' + version + '\\n')",
  "print('wheel package: %s %s (%d files)' % (name, version, len(files)))"
].join('\n');
// Backpressure: if a run asked for acks (params.ack === true), output is
// coalesced into frames and the wasm process is suspended only when the page
// has 256 KiB of output it has not acknowledged yet.  Clients that do not ask
// for acks see the old fire-and-forget event stream.
var OUTPUT_HIGH_WATER = 256 * 1024;
var OUTPUT_FRAME = 32 * 1024;
var _ackSeq = new Map();
var _outputPumps = new Map();
function getPump(id) {
  var key = String(id);
  var p = _outputPumps.get(key);
  if (!p) {
    p = {
      id: id, queue: [], size: 0, seq: 0, frames: new Map(), unacked: 0,
      waiters: [], scheduled: false
    };
    _outputPumps.set(key, p);
  }
  return p;
}
function schedulePump(p) {
  if (p.scheduled) return;
  p.scheduled = true;
  Promise.resolve().then(function () { p.scheduled = false; pumpFlush(p); });
}
function pumpFlush(p, all) {
  while (p.queue.length && (all || p.unacked < OUTPUT_HIGH_WATER)) {
    var stream = p.queue[0].stream;
    var room = all ? OUTPUT_FRAME : Math.min(OUTPUT_FRAME, OUTPUT_HIGH_WATER - p.unacked);
    if (room <= 0) break;
    var parts = [];
    var total = 0;
    while (p.queue.length && p.queue[0].stream === stream && total < room) {
      var item = p.queue[0];
      var take = Math.min(item.data.length, room - total);
      parts.push(take === item.data.length ? item.data : item.data.slice(0, take));
      total += take;
      if (take === item.data.length) p.queue.shift();
      else item.data = item.data.slice(take);
    }
    if (!total) break;
    var frame;
    if (parts.length === 1) frame = parts[0];
    else {
      frame = new Uint8Array(total);
      var at = 0;
      for (var i = 0; i < parts.length; i++) { frame.set(parts[i], at); at += parts[i].length; }
    }
    var seq = ++p.seq;
    p.size -= total;
    p.unacked += total;
    p.frames.set(seq, total);
    postMessage({ event: 'output', id: p.id, stream: stream, data: Uint8Array.from(frame), seq: seq, ack: true });
  }
}
function pumpWake(p) {
  if (!p.waiters.length) return;
  pumpFlush(p, false);
  if (p.unacked + p.size < OUTPUT_HIGH_WATER) {
    var ws = p.waiters;
    p.waiters = [];
    for (var i = 0; i < ws.length; i++) ws[i]();
  }
}
function finishOutput(id) {
  var p = _outputPumps.get(String(id));
  if (!p) return;
  pumpFlush(p, true);
  _outputPumps.delete(String(id));
}
function sendOutput(id, stream, bytes, wantAck) {
  if (!bytes || !bytes.length) return null;
  if (!wantAck) {
    var seq0 = (_ackSeq.get(id) || 0) + 1;
    _ackSeq.set(id, seq0);
    postMessage({ event: 'output', id: id, stream: stream, data: Uint8Array.from(bytes), seq: seq0, ack: false });
    return null;
  }
  var p = getPump(id);
  var data = Uint8Array.from(bytes);
  p.queue.push({ stream: stream, data: data });
  p.size += data.length;
  if (p.unacked + p.size >= OUTPUT_HIGH_WATER) pumpFlush(p, false);
  else schedulePump(p);
  if (p.unacked + p.size >= OUTPUT_HIGH_WATER) {
    return new Promise(function (resolve) { p.waiters.push(resolve); });
  }
  return null;
}

async function getStore(params) {
  var raw = params.storeOptions || {};
  var options = {};
  for (var k in raw) options[k] = raw[k];
  if (params.dbName !== undefined) options.dbName = params.dbName;
  if (params.storeName !== undefined) options.storeName = params.storeName;
  if (params.version !== undefined) options.version = params.version;
  var key = JSON.stringify([options.dbName || null, options.storeName || null,
                             options.version === undefined ? null : options.version]);
  if (!_store || key !== _storeKey) {
    if (_store) _store.close();
    _store = await VosStore.open(options);
    _storeKey = key;
  }
  return _store;
}

async function getPackageStore() {
  if (!_pkgStore)
    _pkgStore = await VosStore.open({ dbName: 'vosjs-packages', storeName: 'packages' });
  return _pkgStore;
}

function needSession() {
  if (!session) throw new Error('boot first');
  return session;
}

function toBytes(v) {
  if (typeof v === 'string') return _encoder.encode(v);
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v);
  throw new TypeError('expected a string, ArrayBuffer, ArrayBufferView or array of bytes, got ' + typeof v);
}

function resultToMessage(r, enc) {
  return {
    code: r.code, seconds: r.seconds, timedOut: !!r.timedOut,
    out: r.out, err: r.err,
    text: r.text, errors: r.errors
  };
}

function spawnShell(params, id) {
  var wantAck = !!params.ack;
  return session.startShell({
    stdin: params.stdin === undefined ? undefined : toBytes(params.stdin),
    env: params.env || undefined,
    rows: params.rows || 24, cols: params.cols || 80,
    onOutput: function (bytes, stream) {
      return sendOutput(id, stream, bytes, wantAck);
    }
  }).then(function (sh) {
    shell = sh;
    shellId = id;
    sh.done.then(function (r) {
      if (shell === sh) { shell = null; shellId = null; }
      finishOutput(id);
      postMessage({ event: 'shellDone', id: id, result: resultToMessage(r) });
    });
    return sh;
  });
}

async function convertWheelToPackage(data) {
  var ps = await getPackageStore();
  var pyPkg;
  try {
    pyPkg = await ps.loadBytes('python3');
  } catch (e) {
    throw new Error('для .whl нужен пакет python3.vwpk: добавьте его через «Добавить пакет из файла»');
  }
  var baseBytes = _bootPackageBytes['base'];
  if (!baseBytes) {
    throw new Error('для .whl нужен запущенный воркер с пакетом base');
  }
  var tmpSys = await VosJS.boot([baseBytes, pyPkg], {});
  var ts = tmpSys.session();
  await ts.write('/tmp/.vos-wheel.py', WHEEL_SCRIPT);
  await ts.write('/tmp/.vos-in.whl', data);
  var r = await ts.run('python3 /tmp/.vos-wheel.py /tmp/.vos-in.whl /tmp/.vos-out.vwpk /tmp/.vos-out.name',
                        {timeout: 120000});
  if (r.code !== 0) {
    var lines = String(r.errors || '').trim().split(/\r?\n/);
    throw new Error('не удалось собрать пакет из .whl' +
                    (lines.length ? ': ' + lines[lines.length - 1] : '') + ' (код ' + r.code + ')');
  }
  var out = await ts.read('/tmp/.vos-out.vwpk');
  var meta = _decoder.decode(await ts.read('/tmp/.vos-out.name')).trim().split('\n');
  var pname = String(meta[0] || '').trim();
  var pver = String(meta[1] || '').trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(pname)) {
    throw new Error('недопустимое имя пакета из .whl: ' + pname);
  }
  if (pname === 'base' || pname === 'tinycc' || pname === 'sqlite3') {
    throw new Error('пакет ' + pname + ' уже встроен в скрипт');
  }
  var saved = await ps.saveBytes(pname, out);
  return { name: pname, version: pver, size: saved.size, updatedAt: saved.updatedAt };
}

async function dispatch(method, params, requestId) {
  params = params || {};
  switch (method) {
    case 'boot': {
      var pkgs = (params.packages || []).map(toBytes);
      var opts = {};
      // Материализатор ELF -> wasm: C-версия wasmmat, собранная в wasm.  В собранном
      // воркере её байты лежат в self.__VOS_WASMMAT_B64 (bundle.py); хозяин может
      // подменить его своим self.__materializeElf(elfBytes).
      if (typeof self.__materializeElf === 'function') opts.materialize = self.__materializeElf;
      else if (self.VosWasmMat && self.__VOS_WASMMAT_B64)
        opts.materialize = self.VosWasmMat.fromBase64(self.__VOS_WASMMAT_B64);
      else if (self.VosWasmMat && self.__VOS_WASMMAT_BYTES__)
        opts.materialize = self.VosWasmMat.fromBytes(self.__VOS_WASMMAT_BYTES__);
      sys = await VosJS.boot(pkgs, opts);
      _bootPackageBytes = {};
      var bootNames = Object.keys(sys.packages);
      for (var bi = 0; bi < bootNames.length; bi++) _bootPackageBytes[bootNames[bi]] = pkgs[bi];
      session = sys.session(params.session || {});
      return { layers: ['wasmcore', 'wasmproc', 'wasmterm', 'vosfs', 'vosjs'], packages: bootNames };
    }
    case 'run': {
      var runAck = !!params.ack;
      var r;
      try {
        r = await session.run(params.command, {
          stdin: params.stdin === undefined ? undefined : toBytes(params.stdin),
          env: params.env || undefined,
          timeout: params.timeout === undefined ? undefined : params.timeout,
          virtualTime: !!params.virtualTime,
          onOutput: function (bytes, stream) {
            return sendOutput(requestId, stream, bytes, runAck);
          }
        });
      } finally {
        finishOutput(requestId);
      }
      return resultToMessage(r);
    }
    case 'ack': {
      var p = _outputPumps.get(String(params.id));
      if (!p) return false;
      var len = null;
      if (params.seq !== undefined && params.seq !== null) {
        if (!p.frames.has(params.seq)) return false;
        len = p.frames.get(params.seq);
        p.frames.delete(params.seq);
      } else if (typeof params.n === 'number') {
        len = params.n;
      } else {
        return false;
      }
      p.unacked = Math.max(0, p.unacked - len);
      pumpWake(p);
      if (p.queue.length) schedulePump(p);
      return true;
    }
    case 'write': await session.write(params.path, toBytes(params.data === undefined ? '' : params.data)); return true;
    case 'read': { var d = await session.read(params.path); return { data: d }; }
    case 'list': return { names: await session.list(params.path === undefined ? '/' : params.path) };
    case 'remove': await session.remove(params.path); return true;
    case 'save': { var tar = await session.save(); return { data: tar }; }
    case 'load': await session.load(toBytes(params.data)); return true;
    case 'startShell': {
      await spawnShell(params, requestId);
      return true;
    }
    case 'shellFeed': if (shell) shell.feed(toBytes(params.data === undefined ? '' : params.data)); return true;
    case 'shellResize': if (shell) shell.resize(params.cols, params.rows); return true;
    case 'shellEnd': if (shell) shell.end(); return true;
    case 'shellStop': if (shell) shell.stop(); return true;
    case 'stop': if (session) session.stop(); return true;
    case 'storeSave': {
      var saveResult = await (await getStore(params)).save(params.name, needSession(), params.options);
      return {
        saved: !!(saveResult && saveResult.saved),
        unchanged: !!(saveResult && saveResult.unchanged),
        name: saveResult && saveResult.name,
        rev: saveResult && saveResult.rev,
        updatedAt: saveResult && saveResult.updatedAt,
        size: saveResult && saveResult.size
      };
    }
    case 'storeLoad': {
      var oldShell = shell;
      if (oldShell) {
        shell = null;
        shellId = null;
        try { oldShell.stop(); } catch (e) {}
        try { await oldShell.done; } catch (e) {}
      }
      var loadError = null;
      try {
        await (await getStore(params)).load(params.name, needSession());
      } catch (e) {
        loadError = e;
      }
      if (oldShell) {
        // A running shell keeps its tree in wasm memory; restart it on the
        // loaded session so the prompt and cwd match the restored files.
        var sid = params.shellId !== undefined ? params.shellId : ('shell-' + (++_shellSeq));
        try {
          await spawnShell({ ack: !!params.ack }, sid);
        } catch (e) {
          if (!loadError) loadError = e;
        }
      }
      if (loadError) throw loadError;
      return true;
    }
    case 'storeList': {
      return { names: await (await getStore(params)).list() };
    }
    case 'storeDelete': {
      var existed = await (await getStore(params)).delete(params.name);
      return { existed: !!existed };
    }
    case 'packageSave': {
      var pname = String(params.name || '');
      if (!pname) throw new Error('package name is required');
      var pdata = toBytes(params.data);
      if (!pdata.length) throw new Error('package is empty');
      var ps = await getPackageStore();
      var saved = await ps.saveBytes(pname, pdata);
      return { name: pname, size: saved.size, updatedAt: saved.updatedAt };
    }
    case 'packageImportWheel': {
      var wheelData = toBytes(params.data);
      if (!wheelData.length) throw new Error('wheel is empty');
      return await convertWheelToPackage(wheelData);
    }
    case 'packageLoad': {
      var pload = await (await getPackageStore()).loadBytes(String(params.name || ''));
      return { data: pload };
    }
    case 'packageList': {
      return { names: await (await getPackageStore()).list() };
    }
    case 'packageDelete': {
      var pd = await (await getPackageStore()).delete(String(params.name || ''));
      return { existed: !!pd };
    }
    default: throw new Error('unknown method: ' + method);
  }
}

self.onmessage = function (ev) {
  var msg = ev.data || {};
  if (!msg || typeof msg.method !== 'string') return;
  Promise.resolve().then(function () { return dispatch(msg.method, msg.params, msg.id); }).then(function (result) {
    var transfer = [];
    if (result && result.data && result.data.buffer) transfer.push(result.data.buffer);
    if (result && result.out && result.out.buffer) transfer.push(result.out.buffer);
    if (result && result.err && result.err.buffer) transfer.push(result.err.buffer);
    try { postMessage({ id: msg.id, ok: true, result: result }, transfer); }
    catch (e) { postMessage({ id: msg.id, ok: true, result: result }); }
  }, function (e) {
    postMessage({ id: msg.id, ok: false, error: String(e && e.message || e),
                  code: e && e.code ? String(e.code) : undefined });
  });
};
