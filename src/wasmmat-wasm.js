// The converter ELF -> wasm that is itself wasm: bin/wasmmat.wasm, built from
// programs/wasmmat/wasmmat.c.  It runs as a program of its own small machine,
// with nothing in it but the two files.  Same work as src/wasmmat.js, same bytes.
(function (root) {
  'use strict';

  // moduleBytes: bin/wasmmat.wasm
  // -> (elf, { copyStack, yieldLoops, stackSize }) -> a promise of the wasm bytes
  function create(moduleBytes) {
    const fs = new root.VosMemFs.MemFs();
    let runs = 0;
    return async function materialize(elf, opts) {
      const id = ++runs, input = '/' + id + '.elf', output = '/' + id + '.wasm';
      const said = [];
      const io = { rows: 24, cols: 80, ready: () => null, write: (b) => said.push(new TextDecoder().decode(b)) };
      const host = root.VosHost.createHost(fs, io, () => null, () => null);
      const argv = ['wasmmat', input, '-o', output];
      if (opts.copyStack) argv.push('--copy-stack');
      if (opts.yieldLoops) argv.push('--yield-loops', String(opts.yieldLoops));
      if (opts.stackSize) argv.push('--stack', String(opts.stackSize));
      fs.writeFile(input, elf);
      try {
        const code = await root.WasmGenCore.create(host, { rootBytes: moduleBytes, rootName: 'wasmmat.wasm', argv }).run();
        if (code) throw new Error(said.join('').trim().replace('wasmmat: ' + input + ': ', '') || 'wasmmat: status ' + code);
        return fs.readFile(output).slice();
      } finally {
        for (const p of [input, output]) try { fs.unlink(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        host.dispose();
      }
    };
  }

  root.WasmMatWasm = { create };
})(typeof globalThis !== 'undefined' ? globalThis : self);
