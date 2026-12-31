// The memory of the machine in Bun, whose engine is Safari's:   npm install && bun test/memory.js [--loads=N] [--big] [-v]
//
// Runs the scenarios N times over, each time in a new worker while the old one is stopped, as a reload of the page does,
// and prints the peak of the process in MB for each load.  -v: for each scenario too, its peak and what is left after it.
// Linux only: RssAnon from /proc.
//
// Safari on iOS gives three memories of wasm at once their pages on demand, every other one takes its whole size at once
// (WebKit, maxNumWasmFastMemories; on a computer there are eight).  The same is set here, FAST=8 for a computer.
'use strict';
const fs = require('fs'), path = require('path');
const { Worker, isMainThread } = require('worker_threads');

if (!isMainThread) {
  require('./node.js');                         // the machine in a worker, the same as for npm test
} else if (!process.versions.bun) {
  console.log('run it with bun');
  process.exit(2);
} else if (!process.env.BUN_JSC_maxNumWasmFastMemories) {
  const r = require('child_process').spawnSync(process.execPath, process.argv.slice(1),
    { stdio: 'inherit', env: Object.assign({}, process.env, { BUN_JSC_maxNumWasmFastMemories: process.env.FAST || '3' }) });
  process.exit(r.status === null ? 1 : r.status);
} else {
  const { Terminal } = require('@xterm/headless');
  require('../src/machine.js');
  require('./scenarios.js');
  const args = process.argv.slice(2), verbose = args.includes('-v');
  const loads = +(args.find((a) => a.startsWith('--loads=')) || '--loads=1').slice(8);
  const now = () => Math.round(/RssAnon:\s+(\d+)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1] / 1024);
  let peak = 0;
  setInterval(() => { peak = Math.max(peak, now()); }, 3).unref();
  (async () => {
    let bad = 0;
    for (let n = 1; n <= loads; n++) {
      const w = new Worker(path.join(__dirname, 'memory.js'));
      const web = { postMessage: (m) => w.postMessage(m), set onmessage(f) { w.on('message', (data) => f({ data })); },
        set onerror(f) { w.on('error', (e) => f(e)); } };
      const term = new Terminal({ rows: 24, cols: 80, scrollback: 5000, allowProposedApi: true });
      let top = 0, sum = '';
      bad += await VosTest.runAll(term, web, undefined, (line) => {
        const p = Math.max(peak, now());
        top = Math.max(top, p);
        peak = 0;
        if (verbose || line.startsWith('FAIL')) console.log(String(p).padStart(5) + String(now()).padStart(6) + '  ' + line);
        sum = line;
      }, 'wasm', args.includes('--big'));
      console.log('load ' + n + ': ' + sum + ', peak ' + top + ' MB, at the end ' + now() + ' MB');
      w.terminate();
      term.dispose();
    }
    process.exit(bad ? 1 : 0);
  })();
}
