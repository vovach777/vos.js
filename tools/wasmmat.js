#!/usr/bin/env node
// src/wasmmat.js from the command line, with the arguments of tinycc's tools/wasmmat.py:
//   node tools/wasmmat.js prog.elf -o prog.wasm [--stack N] [--copy-stack] [--yield-loops N]
'use strict';
const fs = require('fs');
const { materialize, WasmMatError } = require('../src/wasmmat.js');

const opts = {}, files = {};
const argv = process.argv.slice(2);
while (argv.length) {
  const a = argv.shift();
  if (a === '-o') files.out = argv.shift();
  else if (a === '--copy-stack') opts.copyStack = true;
  else if (a === '--stack') opts.stackSize = Number(argv.shift());
  else if (a === '--yield-loops') opts.yieldLoops = Number(argv.shift());
  else files.elf = a;
}
if (!files.elf || !files.out) {
  console.error('usage: node tools/wasmmat.js prog.elf -o prog.wasm [--stack N] [--copy-stack] [--yield-loops N]');
  process.exit(2);
}
try {
  fs.writeFileSync(files.out, materialize(new Uint8Array(fs.readFileSync(files.elf)), opts).wasm);
} catch (e) {
  if (!(e instanceof WasmMatError)) throw e;
  console.error(`wasmmat: ${files.elf}: ${e.message}`);
  process.exit(1);
}
