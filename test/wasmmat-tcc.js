// programs/wasmmat/wasmmat.c built by tcc, for the test that it makes itself: a program of the
// machine, it runs in a small one of its own with nothing in it but the two files.
(function (root) {
  'use strict';

  // moduleBytes: what a converter makes of wasmmat.elf
  // -> (elf, { copyStack, yieldLoops, stackSize, optimize }) -> a promise of the wasm bytes
  function create(moduleBytes) {
    const fs = new root.VosMemFs.MemFs();
    let runs = 0;
    return async function materialize(elf, opts) {
      const id = ++runs, input = '/' + id + '.elf', output = '/' + id + '.wasm';
      const said = [];
      const io = { rows: 24, cols: 80, ready: () => null, write: (b) => said.push(new TextDecoder().decode(b)) };
      const host = root.VosHost.createHost(fs, io, () => null, () => null);
      const argv = ['wasmmat', input, '-o', output];
      if (opts.optimize) argv.push('-O1');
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

  root.WasmMatTcc = { create };
})(typeof globalThis !== 'undefined' ? globalThis : self);
