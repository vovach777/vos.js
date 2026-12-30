'use strict';
(function () {
  const box = document.getElementById('terminal');
  const keys = document.getElementById('keys');
  const term = new Terminal({
    cursorBlink: true, fontSize: 14, scrollback: 5000,
    fontFamily: 'ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace',
    theme: { background: '#101418', foreground: '#d8dee6' }
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(box);

  // On a phone the on-screen keyboard covers the page without resizing it:
  // the visual viewport is the part that is really seen.
  const view = window.visualViewport;
  function layout() {
    if (view) {
      document.body.style.height = view.height + 'px';
      document.body.style.transform = 'translateY(' + view.offsetTop + 'px)';
    }
    fit.fit();
  }
  layout();
  window.addEventListener('resize', layout);
  if (view) { view.addEventListener('resize', layout); view.addEventListener('scroll', layout); }

  const note = (s) => term.write('\x1b[2m' + s + '\x1b[0m\r\n');
  let stopped = false;
  // ?wasmmat=js: programs of tcc go through the converter in JS instead of the one in wasm, which optimizes them
  const converter = new URLSearchParams(location.search).get('wasmmat') || 'wasm';
  const machine = VosMachine.connect(term, new Worker('src/worker.js'), {
    ready() {},
    exit(code) { stopped = true; note('\r\n[sh завершился, код ' + code + '. Нажми Enter, чтобы запустить снова]'); },
    fatal(message) { stopped = true; note('\r\n[машина упала: ' + message + '. Нажми Enter, чтобы запустить снова]'); }
  }, converter);
  term.onData((s) => { if (stopped && s === '\r') { stopped = false; machine.start(); } });
  note('Загружаю BusyBox…');
  machine.start();
  term.focus();

  // Phones have no Ctrl, Esc, Tab and arrows
  const CODES = { 'ctrl-c': '\x03', 'ctrl-d': '\x04', esc: '\x1b', tab: '\t', up: 'A', down: 'B', right: 'C', left: 'D' };
  // iOS shows its own small "Paste" bubble for readText(); taking the focus
  // before the answer would close it. Without the clipboard: a system prompt.
  async function paste() {
    let s;
    try { s = await navigator.clipboard.readText(); } catch (e) { s = window.prompt('Вставь текст сюда:'); }
    if (s) term.paste(s);
    term.focus();
  }
  for (const b of keys.querySelectorAll('button')) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());       // keep the keyboard open
    b.addEventListener('click', () => {
      if (b.dataset.key === 'paste') return paste();
      const c = CODES[b.dataset.key];
      term.input(/^[ABCD]$/.test(c) ? (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + c : c);
      term.focus();
    });
  }
})();
