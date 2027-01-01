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
  // Writes a file as a person would paste it: cat > name << 'E'
  async function type(t, name, lines) {
    await run(t, 'cat > ' + name + " << 'E'\r" + lines.join('\r') + '\rE');
  }
  const same = (got, want) => need(got === want, 'got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));

  // Apart from the rest, in test/?big and node test/node.js --big: a phone may close the page for it.
  const big = [
    // The programs start without a copy of those 200 MB, see spawnProcess in core/wasmcore.js.
    ['python3: 200 MB of objects, ten programs started from there', async (t) => {
      await type(t, 'big.py', ['import subprocess as s, time', 'a = [bytes([i]) * 10**7 for i in range(20)]',
        'print(sum(len(x) for x in a) // 10**6, [x[-1] for x in a] == list(range(20)), flush=True); t = time.time()',
        'print([s.run(["sh", "-c", f"exit {i}"]).returncode for i in range(10)])',
        'print(round((time.time() - t) * 100), "ms each")']);
      const s = await run(t, 'python3 big.py', 120000);
      same(s.replace(/\d+ ms each$/, ''), '200 True\n[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]\n');
      t.note(s.split('\n').pop());
    }]
  ];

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
      same(await run(t, 'ls /bin/busybox /dev'), '/bin/busybox\n\n/dev:\nnull     random   tty      urandom  zero');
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
    ['tcc: hello with printf', async (t) => {
      const cmd = 'tcc hello.c -o hello && ./hello', want = 'Hello from tcc in the browser', at = [Date.now()];
      for (const c of [cmd, cmd, './hello']) { same(await run(t, c, 60000), want); at.push(Date.now()); }
      t.note('first ' + (at[1] - at[0]) + ' ms, again ' + (at[2] - at[1]) + ' ms, only run ' + (at[3] - at[2]) + ' ms');
    }],
    ['tcc: a rebuilt program of the same size is the new one', async (t) => {
      for (const d of [1, 2, 3])
        same(await run(t, "echo 'int main(void) { return " + d + "; }' > r.c; tcc r.c -o r && ./r; echo $?", 60000), String(d));
    }],
    ['tcc: ./test is the program, not the applet', async (t) => {
      await type(t, 'test.c', ['#include <stdio.h>', 'int main(int c, char **v) { printf("%s %d\\n", v[1], c); return 0; }']);
      same(await run(t, 'tcc test.c -o test; ./test mine', 60000), 'mine 2');
    }],
    ['tcc: two files, a header, objects', async (t) => {
      await type(t, 'two.h', ['int twice(int);']);
      await type(t, 'a.c', ['#include "two.h"', 'int main(void) { return twice(21); }']);
      await type(t, 'b.c', ['#include "two.h"', 'int twice(int x) { return 2 * x; }']);
      same(await run(t, 'tcc -c a.c && tcc -c b.c && tcc a.o b.o -o ab && ./ab; echo $?', 60000), '42');
      same(await run(t, 'tcc a.c b.c -o ab2 && ./ab2; echo $?', 60000), '42');
    }],
    ['tcc: the source from a slow pipe and from the terminal, the output into a full pipe', async (t) => {
      await run(t, "echo 'int main(void) { return 8; }' > m.c");
      same(await run(t, '(head -c 9 m.c; sleep 0.3; tail -c +10 m.c) | tcc - -o p', 60000), '');
      same(await run(t, './p; echo $?', 60000), '8');
      t.send('tcc - -o p\r');
      await t.sleep(300);
      t.send('int main(void) { return 9; }\r\x04');
      await t.wait(() => PROMPT.test(t.screen()), 10000, 'prompt after ^D');
      same(await run(t, './p; echo $?', 60000), '9');
      await run(t, "seq 9000 | sed 's/.*/int v&;/' > v.c");
      same(await run(t, "tcc -E v.c | (sleep 0.3; grep -c '^int v')", 60000), '9000');
    }],
    ['tcc: during a long compilation other processes run and Ctrl-C works', async (t) => {
      await run(t, "seq 9000 | sed 's/.*/extern int v&;/' > v.h; seq 150 | sed 's/.*/#include \"v.h\"/' > long.c");
      await run(t, 'while sleep 0.02; do echo; done > ticks &');
      const n = Number(await run(t, 'n=$(wc -l < ticks); tcc -c long.c; echo $(($(wc -l < ticks) - n))', 60000));
      need(n >= 5, 'the other process had ' + n + ' turns');
      await run(t, 'kill $!');
      const from = t.mark(), t0 = Date.now();
      t.send('tcc -c long.c; echo done $?\r');
      await t.sleep(200);
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)) && t.since(from).includes('\n'), 20000, 'prompt after ^C');
      t.note(n + ' turns, ^C after ' + (Date.now() - t0 - 200) + ' ms');
      need(!t.since(from).includes('done 0'), 'the compilation went on to its end');
    }],
    ['tcc: errors of the compiler and of the linker, their status', async (t) => {
      await type(t, 'e.c', ['int main(void) { return x; }']);
      same(await run(t, 'tcc e.c -o e; echo $?; ls e', 60000),
        "e.c:1: error: 'x' undeclared\n1\nls: e: No such file or directory");
      await type(t, 'e.c', ['int f(void);', 'int main(void) { return f(); }']);
      same(await run(t, 'tcc e.c -o e; echo $?', 60000), "tcc: error: unresolved reference to 'f'\n1");
    }],
    ['tcc: scanf from a pipe and from the terminal, floats, malloc, qsort', async (t) => {
      await type(t, 'in.c', ['#include <stdio.h>', '#include <stdlib.h>', 'static int cmp(const void *a, const void *b) {',
        '  double x = *(double *)a, y = *(double *)b;', '  return (x > y) - (x < y);', '}',
        'int main(void) {', '  int n, i;', '  double *v;', '  if (scanf("%d", &n) != 1) return 1;',
        '  v = malloc(n * sizeof *v);', '  for (i = 0; i < n; i++) scanf("%lf", v + i);',
        '  qsort(v, n, sizeof *v, cmp);', '  for (i = 0; i < n; i++) printf("%.3f ", v[i] / 3);',
        '  puts("");', '  return 0;', '}']);
      same(await run(t, "tcc in.c -o in; echo '3 2.5 -1e3 7' | ./in", 60000), '-333.333 0.833 2.333 ');
      const from = t.mark();
      t.send('./in\r');
      await t.sleep(300);
      t.send('2 9\r3\r');
      await t.wait(() => t.since(from).includes('1.000 3.000') && PROMPT.test(t.screen()), 5000, 'the sorted numbers');
    }],
    ['tcc: a program that forks', async (t) => {
      await type(t, 'fk.c', ['#include <stdio.h>', '#include <unistd.h>', '#include <sys/wait.h>', 'int main(void) {',
        '  int p[2], st, i, sum = 0;', '  char c;', '  pipe(p);', '  for (i = 1; i <= 3; i++)',
        '    if (fork() == 0) { c = i * 10; write(p[1], &c, 1); _exit(i); }', '  close(p[1]);',
        '  while (read(p[0], &c, 1) == 1) sum += c;', '  for (i = 0; i < 3; i++) { wait(&st); sum += WEXITSTATUS(st); }',
        '  printf("sum %d\\n", sum);', '  return 0;', '}']);
      same(await run(t, 'tcc fk.c -o fk && ./fk', 60000), 'sum 66');
    }],
    ['tcc: Ctrl-C stops a counting loop of a new program', async (t) => {
      await type(t, 'loop.c', ['int main(void) { volatile long i = 0; for (;;) i++; }']);
      same(await run(t, 'tcc loop.c -o loop', 60000), '');
      const from = t.mark();
      t.send('./loop\r');
      await t.sleep(800);
      need(!t.since(from).includes('\n/') && !t.since(from).includes('\n~'), 'the program is not running');
      const t0 = Date.now();
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)) && t.since(from).includes('\n'), 3000, 'prompt after ^C');
      t.note('^C to prompt ' + (Date.now() - t0) + ' ms');
      same(await run(t, 'echo $?'), '130');
    }],
    ['tcc: a fault kills one program, by a signal', async (t) => {
      // the parent sees the signal, as from a processor: 8 SIGFPE, 11 SIGSEGV; the others go on
      await type(t, 'flt.c', ['#include <stdio.h>', '#include <unistd.h>', '#include <sys/wait.h>', 'volatile int zero;',
        'int deep(int n) { volatile char b[64]; b[0] = n; return deep(n + 1) + b[0]; }', 'int main(void) {', '  int i, st;',
        '  for (i = 0; i < 5; i++) {', '    if (fork() == 0) {', '      if (i == 0) return 1 / zero;', '      if (i == 1) return 1 % zero;',
        '      if (i == 2) return *(volatile int *)0xf0000000UL;',
        '      if (i == 3) return deep(0);', '      return 5;', '    }',
        '    wait(&st);', '    if (WIFSIGNALED(st)) printf("[sig %d]", WTERMSIG(st)); else printf("[exit %d]", WEXITSTATUS(st));', '    fflush(stdout);', '  }',
        '  return 1 / zero;', '}']);
      same(await run(t, 'tcc flt.c -o flt && ./flt; echo " $?"', 60000), '[sig 8][sig 8][sig 11][sig 11][exit 5]Floating point exception\n 136');
    }],
    ['sh: a relative name after cd in a subshell', async (t) => {
      // exec without a fork after chdir: the name is looked up in the new folder
      await run(t, "mkdir -p cdd; printf '#!/bin/sh\\necho found\\n' > cdd/p; chmod 755 cdd/p");
      same(await run(t, '(cd cdd; ./p)'), 'found');
    }],
    ['tcc: undefined behaviour that is refused before the run', async (t) => {
      await type(t, 'sj.c', ['#include <setjmp.h>', 'jmp_buf b;', 'int main(void) { int x = setjmp(b); return x; }']);
      const s = await run(t, 'tcc sj.c -o sj && ./sj; echo $?', 60000);
      need(s.includes('ISO C 7.13.1.1') && !s.endsWith('\n0'), s);
    }],
    ['python3: print; the first run fetches it', async (t) => {
      const at = [Date.now()];
      for (let i = 0; i < 2; i++) { same(await run(t, "python3 -c 'print(6*7)'", 120000), '42'); at.push(Date.now()); }
      t.note('first run ' + (at[1] - at[0]) + ' ms, the second ' + (at[2] - at[1]) + ' ms');
    }],
    ['python3: a traceback and the exit status', async (t) => {
      await type(t, 'z.py', ['import sys', 'print("до", 2**70, 0.1 + 0.2)', 'sys.stdout.flush()', '1/0']);
      same(await run(t, 'python3 z.py; echo $?', 60000), 'до 1180591620717411303424 0.30000000000000004\n' +
        'Traceback (most recent call last):\n  File "/root/z.py", line 4, in <module>\n    1/0\n    ~^~\n' +
        'ZeroDivisionError: division by zero\n1');
    }],
    ['python3: subprocess runs sh, tcc and what tcc made', async (t) => {
      await type(t, 'p.py', ['import subprocess as s',
        'print(s.check_output("echo b; echo a", shell=True, text=True).split())',
        'print(s.run("sort | tr a-z A-Z", shell=True, input="y\\nx\\n", capture_output=True, text=True).stdout.split())',
        'open("q.c", "w").write("#include <stdio.h>\\nint main(void) { printf(\\"%d\\", 6*7); return 5; }")',
        's.run(["tcc", "q.c", "-o", "q"], check=True)',
        'r = s.run(["./q"], capture_output=True); print(r.returncode, r.stdout)']);
      same(await run(t, 'python3 p.py', 60000), "['b', 'a']\n['X', 'Y']\n5 b'42'");
    }],
    ['python3: subprocess without fork: errors, descriptors, folder, signals', async (t) => {
      await type(t, 'sp.py', ['import os, subprocess as s, signal, sys',
        'def e(*a, **k):', '    try: return s.run(*a, **k).returncode', '    except OSError as x: return type(x).__name__, x.filename',
        'os.makedirs("spd", exist_ok=True)', 'open("spd/here", "w").write("#!/bin/sh\\npwd; echo $A-$B; umask\\n")',
        'print(e(["/nope"]), e(["./spd/here"]), e(["true"], cwd="/nope"))', 'os.chmod("spd/here", 0o755)',
        // ./here is looked for in the new folder: between fork and exec the core took the old one
        'print(s.run(["./here"], cwd="spd", env={"A": "1"}, umask=0o77, capture_output=True).stdout.split())',
        'r, w = os.pipe(); r2, w2 = os.pipe()',
        'print(s.run(["sh", "-c", f"echo in >&{w}; echo no >&{w2}"], pass_fds=[w], stderr=s.DEVNULL).returncode != 0, os.read(r, 9))',
        'os.close(w); print(os.read(r, 9))',
        'n = []; signal.signal(signal.SIGCHLD, lambda *a: n.append(1)); e(["/nope"]); s.run(["true"]); print(len(n))',
        // 0, 1 and 2 in the wrong order: stdout comes from 2, stderr from 1
        'a, b = os.dup(1), os.dup(2); f = open("o1", "w+"); g = open("o2", "w+"); os.dup2(f.fileno(), 1); os.dup2(g.fileno(), 2)',
        's.run(["sh", "-c", "echo out; echo err >&2"], stdout=2, stderr=1)', 'os.dup2(a, 1); os.dup2(b, 2); f.seek(0); g.seek(0)',
        'print(f.read().split(), g.read().split())', 'os.close(1); q = s.run(["echo", "x"], stdout=s.PIPE).stdout; os.dup2(a, 1); print(q)',
        'try: print(os.waitpid(-1, os.WNOHANG))', 'except ChildProcessError: print("nobody left")']);
      same(await run(t, 'python3 sp.py', 60000), "('FileNotFoundError', '/nope') ('PermissionError', './spd/here') ('FileNotFoundError', '/nope')\n" +
        "[b'/root/spd', b'1-', b'0077']\nTrue b'in\\n'\nb''\n2\n['err'] ['out']\nb'x\\n'\nnobody left");
    }],
    ['python3: json, re, gzip, sha256, decimal, datetime', async (t) => {
      await type(t, 'm.py', ['import json, re, gzip, hashlib, decimal, datetime',
        'print(json.loads(json.dumps({"a": [1, 2.5, None]})), re.sub(r"(\\w)(\\w)", r"\\2\\1", "abcd"))',
        'print(gzip.decompress(gzip.compress(b"abc" * 999)) == b"abc" * 999, hashlib.sha256(b"").hexdigest()[:8])',
        'print(decimal.Decimal(1) / 7, datetime.date(2026, 12, 30).isoformat())']);
      same(await run(t, 'python3 m.py', 60000), "{'a': [1, 2.5, None]} badc\nTrue e3b0c442\n0.1428571428571428571428571429 2026-12-30");
    }],
    ['python3: sqlite3, a rollback, a function in Python, a file, Ctrl-C in a query', async (t) => {
      await type(t, 's.py', ['import sqlite3', 'c = sqlite3.connect("s.db")',
        'print(c.execute("pragma journal_mode=wal").fetchone(), c.execute("create table t(i integer primary key, s)").rowcount)',
        'c.executemany("insert into t(s) values(?)", (("я" * (i % 7),) for i in range(3000))); c.commit()',
        'try:', '    with c: c.execute("delete from t"); raise ValueError', 'except ValueError: pass',
        'c.create_function("f", 1, lambda x: len(x) * 10)',
        'print(c.execute("select f(s), count(*) from t group by 1 order by 1 limit 2").fetchall()); c.close()',
        'c = sqlite3.connect("s.db"); print(c.execute("select count(*), max(s) from t").fetchone(), flush=True)',
        'try: c.execute("with recursive q(i) as (select 1 union all select i+1 from q) select max(i) from q").fetchone()',
        'except KeyboardInterrupt: print("stopped", c.execute("pragma integrity_check").fetchone())']);
      const from = t.mark();
      t.send('python3 s.py\r');
      await t.wait(() => /\(3000, /.test(t.since(from)), 60000, 'the rows');
      await t.sleep(300);
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)), 5000, 'prompt after ^C');
      same(t.since(from).split('\n').slice(1, 5).join('\n'), "('delete',) -1\n[(0, 429), (10, 429)]\n(3000, 'яяяяяя')\n^Cstopped ('ok',)");
    }],
    ['python3: asyncio, bz2, ctypes, a socket that is not there', async (t) => {
      await type(t, 'a.py', ['import asyncio, bz2, ctypes, socket',
        'print(bz2.decompress(bz2.compress(b"ab" * 50000)) == b"ab" * 50000, len(bz2.compress(b"ab" * 50000)))',
        'class P(ctypes.Structure): _fields_ = [("c", ctypes.c_char), ("x", ctypes.c_double), ("n", ctypes.c_long)]',
        'print(ctypes.sizeof(P), P.x.offset, P(b"a", 1.5, -1).n, ctypes.string_at(b"abc", 2))',
        'try: ctypes.CDLL("libm.so.6")', 'except OSError as e: print(e)',
        'try: socket.create_connection(("example.com", 80))', 'except OSError as e: print(e)',
        'async def f(n): await asyncio.sleep(n / 50); print(n, end=" "); return n * n',
        'async def main():', '    print(await asyncio.gather(f(3), f(1), f(2)))',
        '    try: await asyncio.wait_for(asyncio.Event().wait(), 0.05)', '    except TimeoutError: print("timeout", flush=True)',
        '    await asyncio.sleep(60)',
        'try: asyncio.run(main())', 'except KeyboardInterrupt: print("stopped")']);
      const from = t.mark();
      t.send('python3 a.py\r');
      await t.wait(() => /\ntimeout\n/.test(t.since(from)), 60000, 'timeout');
      t.send('\x03');
      await t.wait(() => PROMPT.test(t.since(from)), 5000, 'prompt after ^C');
      same(t.since(from).split('\n').slice(1, 8).join('\n'), "True 43\n24 8 -1 b'ab'\n" +
        'libm.so.6: cannot open, there are no shared libraries in vos.js\n[Errno -4] there is no network in vos.js\n' +
        '1 2 3 [9, 1, 4]\ntimeout\n^Cstopped');
    }],
    ['python3: three programs write to one sqlite3 database', async (t) => {
      await type(t, 'w.py', ['import sqlite3, sys, time', 'c = sqlite3.connect("w.db", timeout=5, isolation_level=None)',
        'for i in range(30):', '    c.execute("begin immediate")', '    n = c.execute("select n from total").fetchone()[0]',
        '    time.sleep(0.004)  # the others run here, and must wait for the lock',
        '    c.execute("insert into t values(?, ?)", (sys.argv[1], i))',
        '    c.execute("update total set n = ?", (n + 1,)); c.execute("commit"); time.sleep(0.004)']);
      await type(t, 'r.py', ['import sqlite3, sys', 'c = sqlite3.connect("w.db")',
        'if len(sys.argv) > 1: c.executescript("create table t(who, i); create table total(n); insert into total values(0)")',
        'else:', '    print(c.execute("select who, count(*), sum(i) from t group by 1 order by 1").fetchall())',
        '    print(c.execute("select n from total").fetchone(), c.execute("pragma integrity_check").fetchone())',
        '    w = [x for x, in c.execute("select who from t order by rowid")]', '    print("turns", sum(a != b for a, b in zip(w, w[1:])))']);
      same(await run(t, 'python3 r.py new', 60000), '');
      same(await run(t, '(for w in a b c; do python3 w.py $w & done; wait)', 60000), '');
      const s = await run(t, 'python3 r.py', 60000);
      same(s.replace(/turns \d+$/, ''), "[('a', 30, 435), ('b', 30, 435), ('c', 30, 435)]\n(90,) ('ok',)\n");
      const turns = +s.match(/turns (\d+)$/)[1];
      if (turns < 3) throw new Error(`the writers did not overlap: ${turns} turns`);
      t.note(`${turns} turns`);
    }],
    ['python3: fork, the child has a copy of its own', async (t) => {
      await type(t, 'fork.py', ['import os, time', 'a = [bytes([i]) * 10**6 for i in range(10)]; d = {"n": 1}', 't = time.time()',
        'pid = os.fork()', 'if not pid:', '    d["n"] += 1; a[3] = b""', '    print("child", d, sum(map(len, a)), a[9][-1], flush=True)',
        '    os._exit(a[7][5])', 'print("code", os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))',
        'print("parent", d, sum(map(len, a)), a[3][-1])', 'print("fork", round(1000 * (time.time() - t)), "ms")']);
      const s = await run(t, 'python3 fork.py', 60000);
      same(s.replace(/fork \d+ ms$/, ''), "child {'n': 2} 9000000 9\ncode 7\nparent {'n': 1} 10000000 3\n");
      t.note(s.split('\n').pop());
    }],
    ['python3: the prompt, Ctrl-C in a loop and in sleep, Ctrl-D', async (t) => {
      const from = t.mark(), ask = (ms) => t.wait(() => />>> $/.test(t.since(from)), ms || 20000, '>>>');
      t.send('python3\r'); await ask();
      for (const line of ['while 1: pass\r\r', 'import time; time.sleep(20)\r']) {
        t.send(line); await t.sleep(700);
        t.send('\x03'); await t.wait(() => /KeyboardInterrupt\n>>> $/.test(t.since(from)), 5000, 'KeyboardInterrupt');
      }
      t.send('5 + 2\r'); await t.wait(() => /\n7\n>>> $/.test(t.since(from)), 5000, '7');
      t.send('\x04'); await t.wait(() => PROMPT.test(t.since(from)), 5000, 'prompt after ^D');
    }],
    ['tcc: 4000 functions, 36000 lines', async (t) => {
      await type(t, 'gen.awk', ['BEGIN {', '  print "#include <stdio.h>"', '  for (i = 0; i < 4000; i++) {',
        '    printf "static int f%d(int x)\\n{\\n  int i, s = x;\\n  for (i = 0; i < %d; i++)\\n", i, i % 7',
        '    printf "    s = s * 31 + (i ^ %d);\\n  if (s & 1) s ^= %d;\\n  return s;\\n}\\n", i, i', '  }',
        '  print "int main(void) { unsigned s = 0;"', '  for (i = 0; i < 4000; i++) printf "s += f%d(s);\\n", i',
        '  print "printf(\\"%u\\\\n\\", s); return 0; }"', '}']);
      same(await run(t, 'awk -f gen.awk > big.c; wc -l < big.c', 60000), '36003');
      const t0 = Date.now();
      same(await run(t, 'tcc big.c -o big; echo $?', 120000), '0');
      const t1 = Date.now();
      same(await run(t, './big', 120000), '1717032128');         // what gcc -fwrapv gives
      t.note('compile ' + (t1 - t0) + ' ms, convert and run ' + (Date.now() - t1) + ' ms');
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
  // onlyBig: the scenarios of `big` and not of `list`
  async function runAll(term, worker, program, out, converter, onlyBig) {
    let fatal = null, exitCode = null, note = '';
    const machine = root.VosMachine.connect(term, worker, {
      ready() {}, exit(code) { exitCode = code; }, fatal(m, stack) { fatal = m + '\n' + stack; }
    }, converter);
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
    const chosen = onlyBig ? [list[0], ...big] : list;
    let bad = 0, good = 0;
    machine.start(program);
    for (const [name, fn] of chosen) {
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
    out(good + '/' + chosen.length + (fatal ? ' (the machine stopped)' : ''), !bad);
    return bad;
  }

  root.VosTest = { runAll, list };
})(typeof globalThis !== 'undefined' ? globalThis : self);
