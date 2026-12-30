// The converters ELF -> wasm on the same programs: the same bytes? how long?
// In the browser: test/compare.html.  In node, with any ELF files of tcc:
//   node test/compare.js [prog.elf ...]
// With the optimizer (-O1) there are two of them: src/wasmmat.js has none.
(function (root) {
  'use strict';
  const ROUNDS = 5;
  const OPTS = { copyStack: true, yieldLoops: 100000 };       // as in src/worker.js
  const OPTS_O1 = Object.assign({ optimize: true }, OPTS);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  // converters: { name: (elf, opts) -> bytes or a promise }
  // -> { same, bytes, times: { name: { first, again } } }: milliseconds, `again` is the middle one of the rest
  async function compare(elf, converters, opts) {
    const times = {};
    let bytes = null, equal = true;
    for (const name in converters) {
      const ms = [];
      let out;
      for (let i = 0; i < ROUNDS; i++) {
        const t = performance.now();
        out = await converters[name](elf, opts || OPTS);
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
  // the same without JS, optimizing and optimized
  function optimizers(module, own) {
    const clang = root.WasmMatWasm.create(module);
    return { clang, tcc: root.WasmMatTcc.create(clang(own, OPTS_O1)) };
  }
  root.VosCompare = { compare, converters, optimizers, OPTS_O1 };

  if (typeof module !== 'object' || !module.exports) return;
  const fs = require('fs'), path = require('path'), zlib = require('zlib'), vm = require('vm');
  const top = path.join(__dirname, '..');
  globalThis.self = globalThis;
  for (const f of ['src/memfs.js', 'src/host.js', 'core/wasmproc.js', 'core/wasmterm.js', 'core/wasmcore.js', 'src/wasmmat.js',
    'src/wasmmat-wasm.js', 'test/wasmmat-tcc.js']) vm.runInThisContext(fs.readFileSync(path.join(top, f), 'utf8'), { filename: f });
  (async () => {
    const own = new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'wasmmat.elf.gz'))));
    const module = new WebAssembly.Module(fs.readFileSync(path.join(top, 'bin/wasmmat.wasm')));
    const plain = converters(module, own), fast = optimizers(module, own);
    let bad = 0;
    for (const f of process.argv.length > 2 ? process.argv.slice(2) : [null]) {
      const elf = f ? new Uint8Array(fs.readFileSync(f)) : own;
      for (const [all, opts, mark] of [[plain, OPTS, '   '], [fast, OPTS_O1, '-O1']]) {
        const r = await compare(elf, all, opts);
        if (!r.same) bad++;
        console.log(mark + (r.same ? ' same' : ' DIFFERENT') + (f ? '' : ', tcc makes itself') +
          Object.keys(r.times).map((k) => `  ${k} ${r.times[k].first}/${r.times[k].again} ms`).join('') +
          `  ${f ? path.basename(f) : 'wasmmat.elf'} ${elf.length} -> ${r.bytes.length}`);
      }
    }
    process.exit(bad ? 1 : 0);
  })();
})(typeof globalThis !== 'undefined' ? globalThis : self);
