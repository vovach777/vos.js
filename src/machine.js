// Joins a terminal (xterm.js or its headless twin) with the worker.
(function (root) {
  'use strict';
  const enc = new TextEncoder();

  // on: { ready(), exit(code), fatal(message) }
  // converter: 'js' (the default) or 'wasm', what turns the programs of tcc into wasm
  function connect(term, worker, on, converter) {
    let running = false;
    const send = (bytes) => worker.postMessage({ type: 'input', bytes });
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'output') {
        term.write(m.bytes, () => worker.postMessage({ type: 'ack', n: m.bytes.length }));
      } else if (m.type === 'ready') { running = true; on.ready(); }
      else if (m.type === 'exit') { running = false; on.exit(m.code); }
      else if (m.type === 'fatal') { running = false; on.fatal(m.message, m.stack); }
    };
    worker.onerror = (e) => { running = false; on.fatal(e.message || 'worker failed to start', ''); };
    term.onData((s) => { if (running) send(enc.encode(s)); });
    term.onBinary((s) => { if (running) send(Uint8Array.from(s, (c) => c.charCodeAt(0))); });
    term.onResize(({ rows, cols }) => worker.postMessage({ type: 'resize', rows, cols }));
    return {
      start: (program) => worker.postMessage({ type: 'start', rows: term.rows, cols: term.cols, program, converter }),
      running: () => running
    };
  }

  root.VosMachine = { connect };
})(typeof globalThis !== 'undefined' ? globalThis : self);
