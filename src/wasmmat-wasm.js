// The converter ELF -> wasm that is itself wasm: bin/wasmmat.wasm, programs/wasmmat/wasmmat.c built by clang.
// Same work as src/wasmmat.js, same bytes.  With `optimize` (-O1) it makes faster programs, which src/wasmmat.js cannot.
(function (root) {
  'use strict';

  // module: bin/wasmmat.wasm, compiled -> (elf, { stackSize, copyStack, yieldLoops, optimize }) -> the wasm bytes
  function create(module) {
    return function materialize(elf, opts) {
      const out = [], said = [];
      const piece = (p, n) => new Uint8Array(instance.exports.memory.buffer, p >>> 0, n >>> 0);     // above 2 GB they come as negative
      const stop = { status: 0 };
      const instance = new WebAssembly.Instance(module, { host: {
        elf_size: () => elf.length,
        elf_read: (p, n) => { piece(p, n).set(elf.subarray(0, n >>> 0)); },
        write_out: (p, n) => { out.push(piece(p, n).slice()); },
        write_err: (p, n) => { said.push(...piece(p, n)); },
        quit: (status) => { stop.status = status; throw stop; }
      } });
      let status;
      try { status = instance.exports.materialize(opts.copyStack ? 1 : 0, opts.yieldLoops || 0, opts.stackSize || 0, opts.optimize ? 1 : 0); }
      catch (e) { if (e !== stop) throw e; status = e.status; }
      if (status) throw new Error(new TextDecoder().decode(new Uint8Array(said)).trim().replace('wasmmat: in.elf: ', '') || 'wasmmat: status ' + status);
      const all = new Uint8Array(out.reduce((n, b) => n + b.length, 0));
      let at = 0;
      for (const b of out) { all.set(b, at); at += b.length; }
      return all;
    };
  }

  root.WasmMatWasm = { create };
})(typeof globalThis !== 'undefined' ? globalThis : self);
