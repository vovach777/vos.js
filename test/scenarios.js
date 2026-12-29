// What the machine must do, seen from the terminal: the same list runs in a
// browser (test/index.html) and in node (test/node.js).
// t: { send(text), wait(what, ms), screen() up to the cursor, page() whole, sleep(ms), term }
(function (root) {
  'use strict';
  const PROMPT = /# $/;
  const need = (ok, what) => { if (!ok) throw new Error(what); };

  // Types a command, waits for the next prompt, returns what was printed between.
  async function run(t, cmd, ms) {
    const from = t.mark();
    t.send(cmd + '\r');
    await t.wait(() => { const s = t.since(from); return s.includes('\n') && PROMPT.test(s); }, ms || 10000, cmd);
    const lines = t.since(from).split('\n');
    return lines.slice(1, -1).join('\n');
  }
  const same = (got, want) => need(got === want, 'got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));

  const list = [
    ['prompt', async (t) => { await t.wait(() => PROMPT.test(t.screen()), 30000, 'prompt'); }],
    ['typing is echoed, backspace works', async (t) => {
      t.send('echo abX');
      await t.wait(() => /echo abX$/.test(t.screen()), 3000, 'echo of typing');
      same(await run(t, '\x7fc'), 'abc');
    }],
    ['echo hi | cat', async (t) => same(await run(t, 'echo hi | cat'), 'hi')],
    ['ls', async (t) => {
      need((await run(t, 'ls')).includes('readme.txt'), 'no readme.txt');
      same(await run(t, 'ls /bin/busybox /dev'), '/bin/busybox\n\n/dev:\nnull  tty   zero');
    }],
    ['history: arrow up repeats', async (t) => {
      same(await run(t, 'echo $((6*7))'), '42');
      same(await run(t, '\x1b[A'), '42');
    }],
    ['tab completes a file name', async (t) => need((await run(t, 'cat read\t')).includes('WebAssembly'), 'not completed')],
    ['fork: (echo b; echo a) | sort', async (t) => same(await run(t, '(echo b; echo a) | sort'), 'a\nb')],
    ['$(...) and exit status', async (t) => same(await run(t, 'x=$(echo in; exit 7); echo $x $?'), 'in 7')],
    ['files: write, append, move, remove', async (t) => {
      same(await run(t, 'echo 1 > f; echo 2 >> f; mv f g; cat g; rm g; cat g 2>&1; echo $?'),
        "1\n2\ncat: can't open 'g': No such file or directory\n1");
      same(await run(t, 'mkdir -p d/e; echo x > d/e/f; ln -s d/e l; cat l/f; find d; rm -r d l'), 'x\nd\nd/e\nd/e/f');
    }],
    ['gzip and tar round trip', async (t) =>
      same(await run(t, 'seq 5000 > n; tar c n | gzip | gunzip | tar xO | cmp - n; wc -l < n; rm n'), '5000')],
    ['Ctrl-C at the prompt', async (t) => {
      t.send('garbage');
      await t.sleep(100);
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.screen()), 3000, 'prompt after ^C');
      same(await run(t, 'echo alive'), 'alive');
    }],
    ['Ctrl-C stops sleep', async (t) => {
      const t0 = Date.now(), from = t.mark();
      t.send('sleep 20\r');
      await t.sleep(300);
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)) && t.since(from).includes('\n'), 3000, 'prompt after ^C');
      need(Date.now() - t0 < 3000, 'too slow');
      same(await run(t, 'echo $?'), '130');
    }],
    ['Ctrl-C stops a counting loop in the shell', async (t) => {
      const from = t.mark();
      t.send('while :; do :; done\r');
      await t.sleep(500);
      const t0 = Date.now();
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)) && t.since(from).includes('\n'), 3000, 'prompt after ^C');
      t.note('^C to prompt ' + (Date.now() - t0) + ' ms');
      same(await run(t, 'echo alive'), 'alive');
    }],
    ['Ctrl-C stops a counting loop inside awk', async (t) => {
      const from = t.mark();
      t.send("awk 'BEGIN { while (1) i++ }'\r");
      await t.sleep(500);
      const t0 = Date.now();
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)) && t.since(from).includes('\n'), 3000, 'prompt after ^C');
      t.note('^C to prompt ' + (Date.now() - t0) + ' ms');
    }],
    ['Ctrl-C stops a flood of output', async (t) => {
      const from = t.mark();
      t.send('yes\r');
      await t.sleep(700);
      const t0 = Date.now();
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.screen()), 5000, 'prompt after ^C');
      t.note('^C to prompt ' + (Date.now() - t0) + ' ms');
      same(await run(t, 'echo alive'), 'alive');
    }],
    ['a long loop of $((...)) survives the pauses', async (t) =>
      same(await run(t, 'i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo $i', 60000), '20000')],
    ['background job, kill, wait', async (t) =>
      same(await run(t, '(while :; do :; done) & sleep 0.2; kill $!; wait $!; echo $?'), '143')],
    ['date follows the clock', async (t) => {
      const s = Number(await run(t, 'date +%s'));
      need(Math.abs(s - Date.now() / 1000) < 3, 'date says ' + s);
    }],
    ['who and where', async (t) => same(await run(t, 'whoami; pwd; id -u'), 'root\n/root\n0')],
    ['window size', async (t) => same(await run(t, 'stty size'), t.term.rows + ' ' + t.term.cols)],
    ['less reads keys from the terminal behind a pipe', async (t) => {
      t.send('seq 200 | less\r');
      await t.wait(() => t.page().split('\n')[0] === '1', 5000, 'first page');
      t.send(' ');
      await t.wait(() => Number(t.page().split('\n')[0]) > 5, 5000, 'second page');
      t.send('q');
      await t.wait(() => PROMPT.test(t.screen()), 5000, 'prompt after q');
    }],
    ['vi edits and saves', async (t) => {
      t.send('echo one > v; vi v\r');
      await t.wait(() => t.page().startsWith('one\n~'), 5000, 'vi screen');
      t.send('ihello \x1b');
      await t.wait(() => t.page().startsWith('hello one'), 5000, 'typed text');
      await t.sleep(300);
      t.send(':wq\r');
      await t.wait(() => PROMPT.test(t.screen()), 5000, 'prompt after :wq');
      same(await run(t, 'cat v; rm v'), 'hello one');
    }],
    ['50 processes in a row', async (t) => {
      const t0 = Date.now();
      same(await run(t, 'i=0; while [ $i -lt 50 ]; do /bin/true; i=$((i+1)); done; echo $i', 60000), '50');
      t.note(((Date.now() - t0) / 50).toFixed(1) + ' ms each');
    }],
    ['exit, start again, files are still here', async (t) => {
      await run(t, 'echo kept > /tmp/k');
      t.send('exit 3\r');
      same(await t.exited(5000), 3);
      t.restart();
      await t.wait(() => PROMPT.test(t.screen()), 10000, 'prompt');
      same(await run(t, 'cat /tmp/k'), 'kept');
    }]
  ];

  // Runs the list.  out(line) is called for each result; returns the number of failures.
  async function runAll(term, worker, program, out) {
    let fatal = null, exitCode = null, note = '';
    const machine = root.VosMachine.connect(term, worker, {
      ready() {}, exit(code) { exitCode = code; }, fatal(m, stack) { fatal = m + '\n' + stack; }
    });
    const buf = () => term.buffer.active;
    // The text from an absolute line to the cursor; wrapped lines are joined.
    const text = (a) => {
      const b = buf(), last = b.baseY + b.cursorY;
      let s = '';
      for (let y = a; y <= last; y++) {
        const line = b.getLine(y);
        if (!line) continue;
        if (y > a && !line.isWrapped) s += '\n';
        s += line.translateToString(y !== last, 0, y === last ? b.cursorX : undefined);
      }
      return s;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t = {
      term, sleep,
      send: (s) => term.input(s),
      screen: () => text(buf().baseY),
      page: () => { let s = ''; for (let y = 0; y < term.rows; y++) s += buf().getLine(buf().baseY + y).translateToString(true) + '\n'; return s; },
      mark() { const m = term.registerMarker(0); if (!m) throw new Error('a full-screen program is still running'); return m; },
      since: (m) => text(m.line),
      note: (s) => { note = s; },
      restart: () => machine.start(program),
      async wait(cond, ms, what) {
        const end = Date.now() + ms;
        while (!cond()) {
          if (fatal) throw new Error('machine: ' + fatal);
          if (Date.now() > end) throw new Error('timeout: ' + what + '; screen: ' + JSON.stringify(t.screen().slice(-300)));
          await sleep(10);
        }
      },
      async exited(ms) { await t.wait(() => exitCode !== null, ms, 'exit'); const c = exitCode; exitCode = null; return c; }
    };
    let bad = 0, good = 0;
    machine.start(program);
    for (const [name, fn] of list) {
      note = '';
      const t0 = Date.now();
      try { await fn(t); good++; out('PASS ' + name + ' (' + (Date.now() - t0) + ' ms' + (note ? '; ' + note : '') + ')', true); }
      catch (e) {
        bad++;
        out('FAIL ' + name + ': ' + e.message, false);
        if (fatal) break;
        t.send('\x03');                       // back to a prompt for the next one
        await sleep(300);
      }
    }
    out(good + '/' + list.length + (fatal ? ' (the machine stopped)' : ''), !bad);
    return bad;
  }

  root.VosTest = { runAll, list };
})(typeof globalThis !== 'undefined' ? globalThis : self);
