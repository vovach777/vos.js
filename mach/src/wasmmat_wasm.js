// wasmmat_wasm.js — материализатор ELF -> wasm, который сам собран в wasm.
// Порт C-версии (tinycc/tools/wasmmat_c/wasmmat.c), взятой у vovach777/vos.js a7de997
// (programs/wasmmat).  Сам модуль wasm собирает tinycc/tools/build_wasmmat_c.sh из clang.
// Чистый JS без node-глобалов; bytes модуля даёт хозяин (в собранном воркере они лежат
// строкой base64 в self.__VOS_WASMMAT_B64).
(function (global) {
  'use strict';

  var DEFAULT_OPTS = { copyStack: true, yieldLoops: 100000, optimize: true, heapGrows: false };

  function decodeBase64(text) {
    text = String(text || '').replace(/\s+/g, '');
    var abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var clean = text.replace(/=+$/, '');
    var n = (clean.length * 3) >> 2;
    var out = new Uint8Array(n);
    var acc = 0, bits = 0, pos = 0;
    for (var i = 0; i < clean.length; i++) {
      var v = abc.indexOf(clean.charAt(i));
      if (v < 0) throw new Error('bad base64 character');
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out[pos++] = (acc >> bits) & 255; }
    }
    return out.subarray(0, pos);
  }

  function errText(e) { return String((e && e.message) || e || ''); }

  // module: WebAssembly.Module of wasmmat.wasm.
  // -> async function(elfBytes, opts) -> Promise<Uint8Array wasm>
  function create(module) {
    return async function materialize(elf, options) {
      options = options || {};
      var opts = {
        copyStack: options.copyStack !== undefined ? options.copyStack : DEFAULT_OPTS.copyStack,
        yieldLoops: options.yieldLoops !== undefined ? options.yieldLoops : DEFAULT_OPTS.yieldLoops,
        stackSize: options.stackSize || 0,
        optimize: options.optimize !== undefined ? options.optimize : DEFAULT_OPTS.optimize,
        heapGrows: options.heapGrows !== undefined ? options.heapGrows : DEFAULT_OPTS.heapGrows
      };
      var bytes = elf instanceof Uint8Array ? elf : new Uint8Array(elf);
      var out = [], said = [];
      var instance;
      var stop = { status: 0 };
      function piece(p, n) {
        return new Uint8Array(instance.exports.memory.buffer, p >>> 0, n >>> 0);
      }
      instance = new WebAssembly.Instance(module, { host: {
        elf_size: function () { return bytes.length; },
        elf_read: function (p, n) { piece(p, n).set(bytes.subarray(0, n >>> 0)); },
        write_out: function (p, n) { out.push(piece(p, n).slice()); },
        write_err: function (p, n) { var a = piece(p, n); for (var i = 0; i < a.length; i++) said.push(a[i]); },
        quit: function (status) { stop.status = status; throw stop; }
      } });
      var status;
      try {
        status = instance.exports.materialize(opts.copyStack ? 1 : 0, opts.yieldLoops || 0,
                                               opts.stackSize || 0, opts.optimize ? 1 : 0,
                                               opts.heapGrows ? 1 : 0);
      } catch (e) {
        if (e !== stop) throw e;
        status = e.status;
      }
      if (status) {
        var msg = new TextDecoder().decode(new Uint8Array(said)).trim();
        msg = msg.replace(/^wasmmat: in\.elf: /, '');
        throw new Error(msg || ('wasmmat: status ' + status));
      }
      var total = 0, i;
      for (i = 0; i < out.length; i++) total += out[i].length;
      var all = new Uint8Array(total), at = 0;
      for (i = 0; i < out.length; i++) { all.set(out[i], at); at += out[i].length; }
      return all;
    };
  }

  // bytes: wasm bytes of wasmmat.wasm; compilation is lazy, at the first ELF.
  function fromBytes(wasmBytes) {
    var pending = null;
    var materialize = async function (elf, opts) {
      if (!pending) pending = WebAssembly.compile(wasmBytes);
      var module;
      try { module = await pending; }
      catch (e) { pending = null; throw new Error('materialize: cannot compile wasmmat.wasm: ' + errText(e)); }
      return create(module)(elf, opts);
    };
    materialize.options = Object.assign({}, DEFAULT_OPTS);
    return materialize;
  }

  function fromBase64(text) {
    return fromBytes(decodeBase64(text));
  }

  global.VosWasmMat = { create: create, fromBytes: fromBytes, fromBase64: fromBase64,
                         decodeBase64: decodeBase64, DEFAULT_OPTS: DEFAULT_OPTS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
