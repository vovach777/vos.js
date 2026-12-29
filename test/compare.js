// The converters ELF -> wasm on the same programs: the same bytes? how long?
// In the browser: test/compare.html.  In node, with any ELF files of tcc:
//   node test/compare.js [prog.elf ...]
(function (root) {
  'use strict';
  const ROUNDS = 5;
  const OPTS = { copyStack: true, yieldLoops: 100000 };       // as in src/worker.js
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  // converters: { name: (elf, opts) -> bytes or a promise }
  // -> { same, bytes, times: { name: { first, again } } }: milliseconds, `again` is the middle one of the rest
  async function compare(elf, converters) {
    const times = {};
    let bytes = null, equal = true;
    for (const name in converters) {
      const ms = [];
      let out;
      for (let i = 0; i < ROUNDS; i++) {
        const t = performance.now();
        out = await converters[name](elf, OPTS);
        ms.push(performance.now() - t);
      }
      const rest = ms.slice(1).sort((a, b) => a - b);
      times[name] = { first: Math.round(ms[0]), again: Math.round(rest[rest.length >> 1]) };
      if (bytes) equal = equal && same(out, bytes); else bytes = out;
    }
    return { same: equal, bytes, times };
  }

  // module: bin/wasmmat.wasm.  own: the ELF of wasmmat.c, made by tcc.  The third converter is what the
  // second makes of that ELF; from the same ELF it must make itself.
  function converters(module, own) {
    const clang = root.WasmMatWasm.create(module);
    return {
      js: (elf, o) => root.WasmMat.materialize(elf, o).wasm,
      clang,
      tcc: root.WasmMatTcc.create(clang(own, OPTS))
    };
  }
  root.VosCompare = { compare, converters };

  if (typeof module !== 'object' || !module.exports) return;
  const fs = require('fs'), path = require('path'), zlib = require('zlib'), vm = require('vm');
  const top = path.join(__dirname, '..');
  globalThis.self = globalThis;
  for (const f of ['src/memfs.js', 'src/host.js', 'core/wasmproc.js', 'core/wasmterm.js', 'core/wasmcore.js', 'src/wasmmat.js',
    'src/wasmmat-wasm.js', 'test/wasmmat-tcc.js']) vm.runInThisContext(fs.readFileSync(path.join(top, f), 'utf8'), { filename: f });
  (async () => {
    const own = new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'wasmmat.elf.gz'))));
    const all = converters(new WebAssembly.Module(fs.readFileSync(path.join(top, 'bin/wasmmat.wasm'))), own);
    let bad = 0;
    for (const f of process.argv.length > 2 ? process.argv.slice(2) : [null]) {
      const elf = f ? new Uint8Array(fs.readFileSync(f)) : own;
      const r = await compare(elf, all);
      if (!r.same) bad++;
      console.log((r.same ? 'same' : 'DIFFERENT') + (f ? '' : ', tcc makes itself') +
        Object.keys(r.times).map((k) => `  ${k} ${r.times[k].first}/${r.times[k].again} ms`).join('') +
        `  ${f ? path.basename(f) : 'wasmmat.elf'} ${elf.length} -> ${r.bytes.length}`);
    }
    process.exit(bad ? 1 : 0);
  })();
})(typeof globalThis !== 'undefined' ? globalThis : self);
