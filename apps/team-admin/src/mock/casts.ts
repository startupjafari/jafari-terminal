/**
 * asciicast v2 recordings generated in code for mock mode: a shell session
 * with colours, `ls`, a `top`-like full-screen redraw, a long idle gap, a
 * `sudo` password prompt (with keystrokes when input is recorded), a resize,
 * markers. Deterministic for a given seed, so tests can rely on them.
 */

export type CastScript = 'ops' | 'qa' | 'sftp' | 'exec' | 'short';

export interface CastSpec {
  script: CastScript;
  seed: string;
  user: string;
  host: string;
  title: string;
  timestamp: number;
  /** Write `i` events (the space's `recordInput` at the time). */
  withInput: boolean;
}

const ESC = '\x1b';
const RESET = `${ESC}[0m`;
const color = (code: string, text: string) => `${ESC}[${code}m${text}${RESET}`;

/** A tiny deterministic generator (mulberry32) seeded by a string. */
function random(seed: string) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class CastWriter {
  private t = 0;
  private readonly lines: string[] = [];
  readonly rnd: () => number;

  constructor(
    private readonly spec: CastSpec,
    width = 100,
    height = 30,
  ) {
    this.rnd = random(spec.seed);
    this.lines.push(
      JSON.stringify({
        version: 2,
        width,
        height,
        timestamp: spec.timestamp,
        title: spec.title,
        env: { TERM: 'xterm-256color', SHELL: '/bin/bash' },
      }),
    );
  }

  private push(code: string, data: string) {
    this.lines.push(JSON.stringify([Math.round(this.t * 1e6) / 1e6, code, data]));
  }

  wait(secs: number) {
    this.t += secs;
    return this;
  }

  out(data: string, delay = 0) {
    this.t += delay;
    this.push('o', data);
    return this;
  }

  input(data: string) {
    if (this.spec.withInput) this.push('i', data);
    return this;
  }

  resize(cols: number, rows: number) {
    this.push('r', `${cols}x${rows}`);
    return this;
  }

  marker(text: string) {
    this.push('m', text);
    return this;
  }

  prompt(cwd = '~') {
    return this.out(
      `${color('1;32', `${this.spec.user}@${this.spec.host}`)}:${color('1;34', cwd)}$ `,
      0.05,
    );
  }

  /** Types a command: every key echoed by the shell, Enter at the end. */
  type(command: string) {
    this.wait(0.4 + this.rnd() * 0.8);
    for (const ch of command) {
      this.wait(0.05 + this.rnd() * 0.12);
      this.input(ch);
      this.out(ch);
    }
    this.wait(0.2 + this.rnd() * 0.3);
    this.input('\r');
    return this.out('\r\n');
  }

  lines_(text: string[], step = 0.01) {
    for (const line of text) this.out(`${line}\r\n`, step);
    return this;
  }

  text() {
    return `${this.lines.join('\n')}\n`;
  }
}

function ls(w: CastWriter) {
  w.type('ls -la --color=auto');
  w.lines_([
    'total 48',
    `drwxr-x--- 6 ${'deploy'} deploy 4096 Dec  9 11:02 ${color('1;34', '.')}`,
    `drwxr-xr-x 5 root   root   4096 Oct  2 08:17 ${color('1;34', '..')}`,
    `-rw------- 1 deploy deploy 2211 Dec  9 18:40 .bash_history`,
    `-rw-r--r-- 1 deploy deploy 3771 Oct  2 08:17 .bashrc`,
    `drwxrwxr-x 3 deploy deploy 4096 Nov 14 10:21 ${color('1;34', 'releases')}`,
    `lrwxrwxrwx 1 deploy deploy   31 Dec  9 11:02 ${color('1;36', 'current')} -> releases/2026.12.09-1`,
    `-rwxr-xr-x 1 deploy deploy 1204 Nov 14 10:21 ${color('1;32', 'deploy.sh')}`,
    `-rw-r--r-- 1 deploy deploy  611 Nov 14 10:21 ${color('0;33', 'worker.env')}`,
  ]);
}

function top(w: CastWriter, frames: number) {
  w.type('top');
  w.out(`${ESC}[?1049h${ESC}[?25l`, 0.1);
  const procs = ['billing-worker', 'postgres', 'nginx', 'node', 'redis-server', 'sshd', 'systemd'];
  for (let f = 0; f < frames; f += 1) {
    const load = (0.3 + w.rnd() * 0.5).toFixed(2);
    const rows = procs.map((name, i) => {
      const cpu = (w.rnd() * (i === 0 ? 60 : 8)).toFixed(1).padStart(5);
      const mem = (1 + w.rnd() * 9).toFixed(1).padStart(5);
      const pid = String(1200 + i * 337).padStart(5);
      const line = `${pid} deploy    20   0  ${String(800 + i * 91).padStart(6)}m ${String(120 + i * 13).padStart(6)}m ${cpu} ${mem}   ${String(12 + i).padStart(3)}:${String(f * 7 + i).padStart(2, '0')}.4 ${name}`;
      return i === 0 && Number(cpu) > 30 ? color('1', line) : line;
    });
    w.out(
      [
        `${ESC}[H${ESC}[2J`,
        `top - 14:03:${String(10 + f).padStart(2, '0')} up 41 days,  2 users,  load average: ${load}, 0.39, 0.35\r\n`,
        `Tasks: ${color('1', '213')} total,   ${color('1', '1')} running, ${color('1', '212')} sleeping\r\n`,
        `%Cpu(s): ${color('1', (2 + w.rnd() * 9).toFixed(1))} us,  1.2 sy,  0.0 ni, 95.1 id\r\n`,
        `MiB Mem :  15923.4 total,   4120.8 free,   6702.3 used,   5100.3 buff/cache\r\n`,
        '\r\n',
        `${ESC}[7m  PID USER      PR  NI    VIRT    RES  %CPU  %MEM     TIME+ COMMAND              ${RESET}\r\n`,
        rows.join('\r\n'),
      ].join(''),
      f === 0 ? 0.2 : 1,
    );
  }
  w.wait(0.6).input('q');
  w.out(`${ESC}[?25h${ESC}[?1049l`, 0.05);
}

function opsScript(w: CastWriter) {
  w.out(`Last login: Wed Dec  9 09:12:44 2026 from 10.20.0.5\r\n`, 0.3);
  w.prompt();
  ls(w);
  w.prompt();
  w.type('cat current/VERSION');
  w.lines_([color('1;33', '2026.12.09-1 (commit 4f1c2ab)')]);
  w.prompt();
  top(w, 8);
  w.prompt();
  // A long pause: the person read something elsewhere.
  w.wait(95);
  w.resize(120, 32);
  w.out('\r\n', 0.2);
  w.prompt();
  w.type('sudo systemctl restart billing-worker');
  w.out(`[sudo] password for ${'deploy'}: `, 0.1);
  // Not echoed, so not in the output — only in the input track.
  w.wait(1.2);
  for (const ch of 'Winter-2026!') {
    w.wait(0.08 + w.rnd() * 0.1);
    w.input(ch);
  }
  w.input('\r');
  w.out('\r\n', 0.3);
  w.prompt();
  w.type('journalctl -u billing-worker -n 6 --no-pager');
  w.lines_(
    [
      'Dec 09 14:05:01 billing-1 systemd[1]: Stopping billing-worker.service...',
      'Dec 09 14:05:02 billing-1 billing-worker[48122]: draining 3 jobs',
      'Dec 09 14:05:03 billing-1 systemd[1]: billing-worker.service: Deactivated successfully.',
      'Dec 09 14:05:03 billing-1 systemd[1]: Started billing-worker.service.',
      color(
        '1;31',
        'Dec 09 14:05:04 billing-1 billing-worker[48190]: ERROR invoice 88213: gateway timeout',
      ),
      'Dec 09 14:05:05 billing-1 billing-worker[48190]: retrying invoice 88213 in 30s',
    ],
    0.05,
  );
  w.prompt();
  w.type('exit');
  w.out('logout\r\n', 0.1);
}

function qaScript(w: CastWriter) {
  w.prompt();
  w.type('cd ~/suite && ./run-tests.sh --smoke');
  w.out(`${color('1', 'Running 24 smoke tests')}\r\n`, 0.3);
  for (let i = 1; i <= 24; i += 1) {
    const bar = '#'.repeat(Math.round((i / 24) * 30)).padEnd(30, '.');
    w.out(`\r[${bar}] ${String(i).padStart(2)}/24`, 0.15 + w.rnd() * 0.3);
  }
  w.out('\r\n');
  const names = ['login', 'checkout', 'refund', 'invoice-pdf', 'search', 'export-csv'];
  for (const name of names) {
    const ok = name !== 'refund';
    w.out(`${ok ? color('1;32', ' PASS ') : color('1;37;41', ' FAIL ')} ${name}\r\n`, 0.08);
  }
  w.out(`\r\n${color('1;31', '1 failed')}, ${color('1;32', '23 passed')} in 9.42s\r\n`, 0.1);
  w.prompt('~/suite');
  // Went for coffee.
  w.wait(140);
  w.type('grep -n refund report.txt');
  w.lines_([
    `${color('35', '41')}:${color('32', 'refund')}: expected status 200, got 502 (upstream ${color('1;31', 'billing-prod-1')})`,
  ]);
  w.prompt('~/suite');
  w.type('exit');
  w.out('logout\r\n', 0.1);
}

function sftpScript(w: CastWriter) {
  w.marker('sftp started');
  w.wait(14.2);
  w.marker('sftp ended: 18432 bytes from the target');
}

function execScript(w: CastWriter) {
  w.marker('exec: df -h /var/lib/postgresql');
  w.lines_(
    [
      'Filesystem      Size  Used Avail Use% Mounted on',
      `/dev/nvme1n1    500G  ${color('1;31', '461G')}   39G  93% /var/lib/postgresql`,
    ],
    0.2,
  );
}

function shortScript(w: CastWriter) {
  w.prompt();
  w.type('uptime');
  w.lines_([' 10:44:12 up 41 days,  1:02,  1 user,  load average: 0.08, 0.11, 0.09']);
  w.prompt();
  w.type('tail -n 3 /var/log/nginx/error.log');
  w.lines_([
    color(
      '33',
      '2026/12/09 10:41:07 [warn] 811#811: upstream response is buffered to a temporary file',
    ),
    color('31', '2026/12/09 10:42:55 [error] 811#811: connect() failed (111: Connection refused)'),
    color('33', '2026/12/09 10:43:30 [warn] 811#811: an upstream response is buffered'),
  ]);
  w.prompt();
}

/** A generated cast: the file text and its duration in seconds. */
export function generateCast(spec: CastSpec): { text: string; duration: number } {
  const w = new CastWriter(spec);
  const scripts: Record<CastScript, (w: CastWriter) => void> = {
    ops: opsScript,
    qa: qaScript,
    sftp: sftpScript,
    exec: execScript,
    short: shortScript,
  };
  scripts[spec.script](w);
  const text = w.text();
  const last = text.trimEnd().split('\n').pop() ?? '[0]';
  const duration = Number((JSON.parse(last) as [number])[0]) || 0;
  return { text, duration };
}
