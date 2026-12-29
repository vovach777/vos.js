// The scenarios in node: the real src/worker.js in a worker thread, the screen
// is @xterm/headless.  This is not a browser; test/index.html is for that.
//
//   npm install && node test/node.js [path to another busybox.wasm]
'use strict';
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const root = path.join(__dirname, '..');

if (!isMainThread) {
  // What a web worker has and a node thread has not
  const fs = require('fs'), vm = require('vm');
  const dir = path.join(root, 'src');
  globalThis.self = globalThis;
  globalThis.postMessage = (m, list) => parentPort.postMessage(m, list);
  globalThis.importScripts = (...names) => {
    for (const n of names) { const f = path.join(dir, n); vm.runInThisContext(fs.readFileSync(f, 'utf8'), { filename: f }); }
  };
  globalThis.fetch = async (u) => {
    const b = fs.readFileSync(path.resolve(dir, u));
    return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) };
  };
  importScripts('worker.js');
  parentPort.on('message', (data) => globalThis.onmessage({ data }));
} else {
  const { Terminal } = require('@xterm/headless');
  require('../src/machine.js');
  require('./scenarios.js');
  const w = new Worker(__filename);
  // the interface of a web worker
  const web = { postMessage: (m) => w.postMessage(m), set onmessage(f) { w.on('message', (data) => f({ data })); },
    set onerror(f) { w.on('error', (e) => f(e)); } };
  const term = new Terminal({ rows: 24, cols: 80, scrollback: 5000, allowProposedApi: true });
  const program = process.argv[2] && path.resolve(process.argv[2]);
  VosTest.runAll(term, web, program, (s) => console.log(s)).then((bad) => process.exit(bad ? 1 : 0));
}
