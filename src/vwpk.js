// A package of vos-packages, *.vwpk: a zip with package.json, code/PROGRAM.wasm and files/, the tree
// laid over the root.  read(bytes) gives a promise of Map(name -> Uint8Array).
'use strict';
(function (root) {
  async function inflate(b) {
    const d = new DecompressionStream('deflate-raw'), w = d.writable.getWriter();
    w.write(b).catch(() => {});                     // broken data is an error of the reading side too
    w.close().catch(() => {});
    return new Uint8Array(await new Response(d.readable).arrayBuffer());
  }

  async function read(zip) {
    const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength), text = new TextDecoder();
    let end = zip.length - 22;                      // the directory is found from the end of the file
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error('not a package: no zip directory');
    const jobs = [];
    for (let n = v.getUint16(end + 10, true), at = v.getUint32(end + 16, true); n > 0; n--) {
      if (v.getUint32(at, true) !== 0x02014b50) throw new Error('a broken package');
      const method = v.getUint16(at + 10, true), packed = v.getUint32(at + 20, true), size = v.getUint32(at + 24, true);
      const len = v.getUint16(at + 28, true), head = v.getUint32(at + 42, true);
      const name = text.decode(zip.subarray(at + 46, at + 46 + len));
      at += 46 + len + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
      if (name.endsWith('/')) continue;
      if (method !== 0 && method !== 8) throw new Error(name + ': an unknown way of packing, ' + method);
      const from = head + 30 + v.getUint16(head + 26, true) + v.getUint16(head + 28, true);
      jobs.push({ name, method, size, b: zip.subarray(from, from + packed) });
    }
    const out = new Map();
    let next = 0;
    const work = async () => {
      while (next < jobs.length) {
        const j = jobs[next++], b = j.method ? await inflate(j.b) : j.b.slice();
        if (b.length !== j.size) throw new Error(j.name + ': ' + b.length + ' bytes, not ' + j.size);
        out.set(j.name, b);
      }
    };
    await Promise.all(Array.from({ length: 16 }, work));
    return out;
  }

  root.Vwpk = { read };
})(typeof globalThis !== 'undefined' ? globalThis : self);
