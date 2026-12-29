// The two converters ELF -> wasm on the same programs: the same bytes? how long?
// In the browser: test/compare.html.  In node, with any ELF files of tcc:
//   node test/compare.js [prog.elf ...]
(function (root) {
  'use strict';
  const ROUNDS = 5;
  const OPTS = { copyStack: true, yieldLoops: 100000 };       // as in src/worker.js
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  // -> { same, js: { first, again }, wasm: { first, again }, bytes }: milliseconds, `again` is the middle one of the rest
  async function compare(elf, inWasm) {
    const out = {}, res = {};
    for (const [name, f] of [['js', (e) => root.WasmMat.materialize(e, OPTS).wasm], ['wasm', (e) => inWasm(e, OPTS)]]) {
      const ms = [];
      for (let i = 0; i < ROUNDS; i++) {
        const t = performance.now();
        out[name] = await f(elf);
        ms.push(performance.now() - t);
      }
      const rest = ms.slice(1).sort((a, b) => a - b);
      res[name] = { first: Math.round(ms[0]), again: Math.round(rest[rest.length >> 1]) };
    }
    return Object.assign(res, { same: same(out.js, out.wasm), bytes: out.wasm });
  }
  root.VosCompare = { compare, same };

  if (typeof module !== 'object' || !module.exports) return;
  const fs = require('fs'), path = require('path'), zlib = require('zlib'), vm = require('vm');
  const top = path.join(__dirname, '..');
  globalThis.self = globalThis;
  for (const f of ['src/memfs.js', 'src/host.js', 'core/wasmproc.js', 'core/wasmterm.js', 'core/wasmcore.js', 'src/wasmmat.js', 'src/wasmmat-wasm.js'])
    vm.runInThisContext(fs.readFileSync(path.join(top, f), 'utf8'), { filename: f });
  (async () => {
    const program = new Uint8Array(fs.readFileSync(path.join(top, 'bin/wasmmat.wasm')));
    const inWasm = root.WasmMatWasm.create(program);
    const own = path.join(__dirname, 'wasmmat.elf.gz');
    let bad = 0;
    for (const f of process.argv.length > 2 ? process.argv.slice(2) : [own]) {
      const elf = new Uint8Array(f === own ? zlib.gunzipSync(fs.readFileSync(f)) : fs.readFileSync(f));
      const r = await compare(elf, inWasm);
      const itself = f !== own || same(r.bytes, program);
      if (!r.same || !itself) bad++;
      console.log(`${r.same ? 'same' : 'DIFFERENT'}${f === own ? itself ? ', its own wasm' : ', NOT its own wasm' : ''}` +
        `  js ${r.js.first}/${r.js.again} ms  wasm ${r.wasm.first}/${r.wasm.again} ms  ${path.basename(f)} ${elf.length} -> ${r.bytes.length}`);
    }
    process.exit(bad ? 1 : 0);
  })();
})(typeof globalThis !== 'undefined' ? globalThis : self);
