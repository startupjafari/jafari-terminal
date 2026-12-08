import { Terminal } from '@xterm/xterm';
import { afterEach, describe, expect, it } from 'vitest';

import { CommandWatcher, decode633, isReport, nesting } from './watch';

/**
 * A real xterm (not opened: jsdom has no layout) fed like an SSH shell:
 * `key` is what the user types (xterm's onData), `out` what the server sends.
 */
function setup(cols = 60) {
  const term = new Terminal({ cols, rows: 12, allowProposedApi: true, scrollback: 200 });
  const seen: { line: string; cwd: string | null }[] = [];
  const watcher = new CommandWatcher(term, { onCommand: (line, cwd) => seen.push({ line, cwd }) });
  const out = (s: string) => new Promise<void>((r) => term.write(s, r));
  const key = (s: string) => term.input(s, true);
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** Types `text` with the shell echoing every key. */
  const type = async (text: string) => {
    for (const ch of text) {
      key(ch);
      await out(ch);
    }
  };
  /** Enter, the shell's newline, optional output and the next prompt. */
  const enter = async (output = '', prompt = 'me@web1:~$ ') => {
    key('\r');
    await out(`\r\n${output}${prompt}`);
    await flush();
  };
  cleanup.push(() => {
    watcher.dispose();
    term.dispose();
  });
  return { term, watcher, seen, out, key, type, enter, flush };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

const lines = (seen: { line: string }[]) => seen.map((s) => s.line);

describe('typed lines (no shell integration)', () => {
  it('reads what the shell echoed once the line is submitted', async () => {
    const t = setup();
    await t.out('me@web1:~$ ');
    await t.type('docker ps -a');
    await t.enter('CONTAINER ID   IMAGE\r\n');
    await t.type('free -h');
    await t.enter();
    expect(lines(t.seen)).toEqual(['docker ps -a', 'free -h']);
    expect(t.watcher.lastSource).toBe('typed');
  });

  it('answers xterm sends by itself do not start a line', async () => {
    const t = setup();
    // The prompt asks where the cursor is before it is drawn in full.
    await t.out('me@web1');
    t.key('\x1b[1;8R');
    t.key('\x1b[I');
    await t.out(':~$ ');
    await t.type('free');
    await t.enter();
    expect(lines(t.seen)).toEqual(['free']);
    expect(isReport('\x1b[?1;2c')).toBe(true);
    expect(isReport('\x1b]11;rgb:0000/0000/0000\x1b\\')).toBe(true);
    expect(isReport('\x1b[A')).toBe(false);
    expect(isReport('q')).toBe(false);
  });

  it('waits for a slow echo', async () => {
    const t = setup();
    await t.out('$ ');
    for (const ch of 'df -h\r') t.key(ch);
    await t.flush();
    expect(t.seen).toEqual([]);
    await t.out('df -h');
    expect(t.seen).toEqual([]);
    await t.out('\r\nFilesystem  Size\r\n$ ');
    expect(lines(t.seen)).toEqual(['df -h']);
  });

  it('takes the line the shell shows after history and editing keys', async () => {
    const t = setup();
    await t.out('me@web1:~$ ');
    t.key('\x1b[A'); // ↑: the shell draws the recalled line
    await t.out('docker images');
    t.key('\x1b[D'); // ←, then a backspace redraw
    await t.out('\b\x1b[K');
    await t.out('s');
    await t.enter();
    expect(lines(t.seen)).toEqual(['docker images']);
  });

  it('nothing the screen does not show (a password prompt)', async () => {
    const t = setup();
    await t.out('[sudo] password for me: ');
    for (const ch of 'docker ps') t.key(ch);
    await t.enter('', 'me@web1:~$ ');
    expect(t.seen).toEqual([]);
  });

  it('nothing inside a full-screen program', async () => {
    const t = setup();
    await t.out('$ ');
    await t.type('vim x');
    await t.enter('\x1b[?1049h', '');
    expect(lines(t.seen)).toEqual(['vim x']);
    await t.type(':!docker ps');
    t.key('\r');
    await t.out('\r\n');
    await t.flush();
    await t.out('\x1b[?1049l');
    expect(lines(t.seen)).toEqual(['vim x']);
  });

  it('nothing for a multi-line paste or keys sent before the prompt came back', async () => {
    const t = setup();
    await t.out('$ ');
    t.key('\x1b[200~docker ps\rfree\x1b[201~');
    await t.out('docker ps\r\n> free');
    await t.enter();
    t.key('free\rdf\r');
    await t.out('free\r\n$ df\r\n$ ');
    await t.flush();
    expect(t.seen).toEqual([]);
    // The next ordinary line is read again.
    await t.type('df -h');
    await t.enter();
    expect(lines(t.seen)).toEqual(['df -h']);
  });

  it('Ctrl-C drops the line; the next one starts at the new prompt', async () => {
    const t = setup();
    await t.out('$ ');
    await t.type('dock');
    t.key('\x03');
    await t.out('^C\r\n$ ');
    await t.type('free');
    await t.enter();
    expect(lines(t.seen)).toEqual(['free']);
  });

  it('joins a line the terminal wrapped', async () => {
    const t = setup(20);
    await t.out('me@web1:~$ ');
    await t.type('ls -la /var/lib/docker/volumes');
    await t.enter();
    expect(lines(t.seen)).toEqual(['ls -la /var/lib/docker/volumes']);
  });

  it('cuts a right prompt (zsh RPROMPT) at the right edge', async () => {
    const t = setup(40);
    await t.out('% \x1b[34Grprompt\x1b[3G');
    await t.type('free -h');
    await t.enter('', '% ');
    expect(lines(t.seen)).toEqual(['free -h']);
  });

  it('gives up when the echo never comes', async () => {
    let now = 0;
    const term = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    const seen: string[] = [];
    const w = new CommandWatcher(term, { onCommand: (l) => seen.push(l) }, () => now);
    cleanup.push(() => {
      w.dispose();
      term.dispose();
    });
    await new Promise<void>((r) => term.write('$ ', r));
    for (const ch of 'free\r') term.input(ch, true);
    now = 10_000;
    await new Promise<void>((r) => term.write('free\r\n$ ', r));
    expect(seen).toEqual([]);
  });
});

describe('shell integration marks', () => {
  const A = '\x1b]133;A\x07';
  const B = '\x1b]133;B\x07';
  const C = '\x1b]133;C\x07';
  const D = (code = 0) => `\x1b]133;D;${code}\x07`;

  it('reads the input between B and C and stops reading keys', async () => {
    const t = setup();
    await t.out(`${A}me@web1:~$ ${B}`);
    await t.type('journalctl -fu nginx');
    t.key('\r');
    await t.out(`\r\n${C}`);
    expect(lines(t.seen)).toEqual(['journalctl -fu nginx']);
    expect(t.watcher.marks).toBe(true);
    expect(t.watcher.lastSource).toBe('marks');
    // Keys alone no longer report anything: only the marks do.
    await t.out(`-- Logs begin --\r\n${D(130)}${A}$ ${B}`);
    await t.type('free');
    t.key('\r');
    await t.out('\r\n');
    await t.flush();
    expect(lines(t.seen)).toEqual(['journalctl -fu nginx']);
  });

  it('prefers the command line of 633;E (VS Code scripts) and their Cwd', async () => {
    const t = setup();
    await t.out('\x1b]633;P;Cwd=/srv/app\x07\x1b]633;A\x07$ \x1b]633;B\x07');
    await t.type('git status');
    t.key('\r');
    await t.out('\r\n\x1b]633;E;git status\\x3b echo \\\\ok;nonce\x07\x1b]633;C\x07');
    expect(t.seen).toEqual([{ line: 'git status; echo \\ok', cwd: '/srv/app' }]);
  });

  it('nothing for a multi-line command (continuation prompt)', async () => {
    const t = setup();
    await t.out(`${A}$ ${B}`);
    await t.type('docker ps \\');
    t.key('\r');
    await t.out('\r\n> ');
    await t.type('-a');
    t.key('\r');
    await t.out(`\r\n${C}`);
    expect(t.seen).toEqual([]);
  });

  it('a nesting command that ends without a prompt of its own resumes at D', async () => {
    const t = setup();
    await t.out(`${A}$ ${B}`);
    await t.type('ssh nowhere');
    t.key('\r');
    await t.out(`\r\n${C}ssh: Could not resolve hostname\r\n`);
    expect(t.watcher.paused).toBe(true);
    await t.out(`${D(255)}${A}$ ${B}`);
    expect(t.watcher.paused).toBe(false);
    await t.type('docker ps');
    t.key('\r');
    await t.out(`\r\n${C}`);
    expect(lines(t.seen)).toEqual(['docker ps']);
  });

  it('a nested shell with marks stays paused until its exit', async () => {
    const t = setup();
    const run = async (cmd: string, after = '') => {
      await t.out(`${A}$ ${B}`);
      await t.type(cmd);
      t.key('\r');
      await t.out(`\r\n${C}${after}`);
    };
    await run('ssh other');
    await run('docker ps', `out\r\n${D()}`);
    expect(t.seen).toEqual([]);
    await run('exit', `${D()}`);
    expect(t.watcher.paused).toBe(false);
    await run('docker ps');
    expect(lines(t.seen)).toEqual(['docker ps']);
  });
});

describe('cwd and other machines', () => {
  it('OSC 7 gives the directory; another host pauses until this one is back', async () => {
    const t = setup();
    await t.out('\x1b]7;file://web1/srv/my%20app\x07$ ');
    await t.type('ls -la');
    await t.enter('', '\x1b]7;file://web1/srv/my%20app\x07$ ');
    expect(t.seen).toEqual([{ line: 'ls -la', cwd: '/srv/my app' }]);
    await t.out('\x1b]7;file://db2/root\x07');
    expect(t.watcher.paused).toBe(true);
    await t.type('ls -la');
    await t.enter();
    expect(t.seen).toHaveLength(1);
    await t.out('\x1b]7;file://web1/etc\x07');
    await t.type('ls -la');
    await t.enter();
    expect(t.seen[1]).toEqual({ line: 'ls -la', cwd: '/etc' });
  });

  it('typed: pauses inside ssh and resumes after exit', async () => {
    const t = setup();
    await t.out('me@web1:~$ ');
    await t.type('ssh db2');
    await t.enter('Welcome\r\n', 'me@db2:~$ ');
    await t.type('docker ps');
    await t.enter('', 'me@db2:~$ ');
    expect(t.seen).toEqual([]);
    await t.type('exit');
    await t.enter('logout\r\n', 'me@web1:~$ ');
    await t.type('docker ps');
    await t.enter();
    expect(lines(t.seen)).toEqual(['docker ps']);
  });

  it('typed: the own prompt seen again ends a failed ssh', async () => {
    const t = setup();
    await t.out('me@web1:~$ ');
    await t.type('ssh nowhere');
    await t.enter('ssh: Could not resolve hostname nowhere\r\n', 'me@web1:~$ ');
    expect(t.watcher.paused).toBe(true);
    await t.type('free -m');
    await t.enter();
    expect(lines(t.seen)).toEqual(['free -m']);
  });

  it('typed: Ctrl-D at an empty line leaves an interpreter', async () => {
    const t = setup();
    await t.out('$ ');
    await t.type('python3');
    await t.enter('Python 3.12\r\n', '>>> ');
    await t.type('free');
    await t.enter('', '>>> ');
    expect(t.seen).toEqual([]);
    t.key('\x04');
    await t.out('\r\n$ ');
    await t.type('free');
    await t.enter('', '$ ');
    expect(lines(t.seen)).toEqual(['free']);
  });

  it('a root shell on this host does not pause, its exit pops it first', async () => {
    const t = setup();
    await t.out('$ ');
    await t.type('ssh other');
    await t.enter('', 'other$ ');
    await t.type('sudo -i');
    await t.enter('', 'other# ');
    await t.type('exit');
    await t.enter('', 'other$ ');
    expect(t.watcher.paused).toBe(true);
    await t.type('exit');
    await t.enter('', '$ ');
    expect(t.watcher.paused).toBe(false);
  });

  it('stops listening when disposed', async () => {
    const t = setup();
    t.watcher.dispose();
    await t.out('$ ');
    await t.type('free');
    await t.enter();
    expect(t.seen).toEqual([]);
  });
});

describe('nesting', () => {
  it.each([
    ['ssh web2', 'foreign'],
    ['ssh -p 2222 me@web2', 'foreign'],
    ['sudo ssh root@x', 'foreign'],
    ['mosh web2', 'foreign'],
    ['docker exec -it web bash', 'foreign'],
    ['docker exec -ti web sh', 'foreign'],
    ['docker container exec -it web sh', 'foreign'],
    ['docker run --rm -it ubuntu', 'foreign'],
    ['docker attach web', 'foreign'],
    ['docker compose exec app sh', 'foreign'],
    ['docker-compose exec app sh', 'foreign'],
    ['kubectl exec -it web-1 -- sh', 'foreign'],
    ['kubectl -n prod exec -it web-1 -- sh', 'foreign'],
    ['lxc exec c1 -- bash', 'foreign'],
    ['psql -U postgres', 'foreign'],
    ['mysql -u root -p', 'foreign'],
    ['redis-cli', 'foreign'],
    ['redis-cli -h cache', 'foreign'],
    ['python3', 'foreign'],
    ['python3 -i app.py', 'foreign'],
    ['node', 'foreign'],
    ['sqlite3 app.db', 'foreign'],
    ['sudo -i', 'same'],
    ['sudo -s', 'same'],
    ['su -', 'same'],
    ['su postgres', 'same'],
    ['bash', 'same'],
    ['zsh -l', 'same'],
  ])('%s → %s', (line, kind) => {
    expect(nesting(line)).toBe(kind);
  });

  it.each([
    'docker exec web ls',
    'docker run --rm alpine echo hi',
    'kubectl exec web-1 -- ls',
    'psql -c "select 1"',
    'mysql -e "show databases"',
    'redis-cli ping',
    'python3 app.py',
    'python3 -m http.server',
    'node server.js',
    'sqlite3 app.db "select 1"',
    'bash script.sh',
    'bash -c "ls"',
    'su -c id',
    'sudo docker ps',
    'docker ps',
  ])('%s → stays', (line) => {
    expect(nesting(line)).toBeNull();
  });

  it('decodes 633;E', () => {
    expect(decode633('a\\x3bb\\\\c')).toBe('a;b\\c');
  });
});
