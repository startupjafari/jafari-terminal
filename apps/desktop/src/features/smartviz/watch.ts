import type { IBuffer, IDisposable, IMarker, Terminal } from '@xterm/xterm';

import { parseLine } from './lexer';
import { unwrap } from './match';

/**
 * Knows which command line the user submitted in a terminal (ТЗ §23,
 * ADR-0031) without touching the terminal: it reads, it never writes, and
 * it never changes what the shell gets.
 *
 * Two sources, the first one the shell offers wins:
 * 1. Shell integration marks — OSC 133 (FinalTerm; fish 4, kitty/WezTerm
 *    scripts, starship's and many prompt frameworks) and OSC 633 (VS Code's
 *    scripts, with the command line itself in `633;E`). `B` marks where the
 *    input starts, `C` that it runs: the line is what the shell displayed
 *    between them.
 * 2. Otherwise, the line the user submitted with Enter, read from the screen
 *    once the shell has echoed it: from where the cursor was at the first key
 *    of the line (the end of the prompt) to the end of that logical line.
 *    What the shell's line editor showed is what it runs, so history, Tab
 *    completion and editing keys are fine. Whatever makes that uncertain
 *    gives nothing: a full-screen program (alternate screen), text typed
 *    before the prompt came back, a multi-line command, a paste of several
 *    lines, input the screen does not show (a password prompt).
 *
 * A session the user leaves for another machine or an interpreter (`ssh`,
 * `docker exec -it`, `psql`, `python3`) is paused until they come back: the
 * section would show this server's data, not that one's. Back means `exit`
 * (and friends) or Ctrl-D at an empty line, the shell's own prompt seen
 * again, the mark that the command ended, or the cwd host (OSC 7) of this
 * server again.
 */
export interface WatchEvents {
  /** A command line was submitted at this server's own shell. */
  onCommand(line: string, cwd: string | null): void;
}

/** How a line was read (diagnostics, tests). */
export type WatchSource = 'marks' | 'typed';

interface InputStart {
  marker: IMarker;
  x: number;
}

/** A level the user went into: another machine / an interpreter, or the same host. */
interface Level {
  foreign: boolean;
  /** The prompt text before the command that entered it (to see the shell's prompt again). */
  prompt: string | null;
}

/** Bracketed paste markers (xterm adds them when the shell asked for it). */
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** How long the screen may take to echo a submitted line (slow links). */
export const ECHO_TIMEOUT_MS = 5000;

export class CommandWatcher implements IDisposable {
  private readonly disposables: IDisposable[] = [];
  /** The shell sends integration marks: the typed fallback is off. */
  marks = false;
  /** Directory the shell reported (OSC 7 / 633;P Cwd), when it did. */
  cwd: string | null = null;
  private homeHost: string | null = null;
  private foreignHost = false;
  private readonly levels: Level[] = [];
  /** The command that entered the last level ran under marks and has not ended yet. */
  private nestOpen = false;
  // marks
  private markStart: InputStart | null = null;
  private explicitLine: string | null = null;
  // typed
  private typedStart: InputStart | null = null;
  /** The current line cannot be read (a multi-line paste, keys sent before Enter's echo). */
  private typedBroken = false;
  private pending: { start: InputStart; until: number } | null = null;
  lastSource: WatchSource | null = null;

  constructor(
    private readonly term: Terminal,
    private readonly events: WatchEvents,
    private readonly now: () => number = Date.now,
  ) {
    const osc = (id: number, f: (data: string) => void) =>
      this.disposables.push(
        term.parser.registerOscHandler(id, (data) => {
          try {
            f(data);
          } catch {
            // A malformed mark never breaks the terminal.
          }
          return true;
        }),
      );
    osc(133, (d) => this.onMark(d, false));
    osc(633, (d) => this.onMark(d, true));
    osc(7, (d) => this.onCwd(d));
    this.disposables.push(term.onData((d) => this.onData(d)));
    this.disposables.push(term.onWriteParsed(() => this.checkPending()));
  }

  dispose() {
    for (const d of this.disposables.splice(0)) d.dispose();
    this.markStart?.marker.dispose();
    this.typedStart?.marker.dispose();
    this.pending?.start.marker.dispose();
    this.markStart = this.typedStart = this.pending = null;
  }

  /** True while the user is in another machine or an interpreter. */
  get paused(): boolean {
    return this.foreignHost || this.levels.some((l) => l.foreign);
  }

  get depth(): number {
    return this.levels.length;
  }

  // ── shell integration marks ──

  private onMark(data: string, vscode: boolean) {
    const [kind, ...rest] = data.split(';');
    switch (kind) {
      case 'A':
        // A prompt while the last nesting command still runs: the nested
        // shell has marks too — its `exit` will be seen.
        this.nestOpen = false;
        return;
      case 'B':
        this.marks = true;
        this.markStart?.marker.dispose();
        this.markStart = this.startHere();
        this.explicitLine = null;
        return;
      case 'E':
        if (vscode && rest.length > 0) this.explicitLine = decode633(rest[0]!);
        return;
      case 'P':
        if (vscode) {
          const prop = rest.join(';');
          if (prop.startsWith('Cwd=')) this.setCwd(decode633(prop.slice(4)), null);
        }
        return;
      case 'C': {
        this.marks = true;
        const start = this.markStart;
        this.markStart = null;
        const explicit = this.explicitLine;
        this.explicitLine = null;
        if (this.term.buffer.active.type !== 'normal') {
          start?.marker.dispose();
          return;
        }
        let line: string | null = null;
        let prompt: string | null = null;
        if (start) {
          const read = readInput(this.term.buffer.normal, start, this.term.cols);
          // The cursor is on the line after the input once the shell runs it.
          if (read && read.endRow + 1 === cursorRow(this.term.buffer.normal)) line = read.text;
          prompt = promptText(this.term.buffer.normal, start);
          start.marker.dispose();
        }
        if (explicit !== null && !explicit.includes('\n')) line = explicit;
        if (line !== null) this.submitted(line, prompt, 'marks');
        return;
      }
      case 'D':
        if (this.nestOpen) {
          // It ended without a prompt of its own: a failed `ssh`, or a
          // nested shell without marks that was left.
          this.nestOpen = false;
          this.levels.pop();
        }
        return;
    }
  }

  // ── OSC 7: file://host/path ──

  private onCwd(data: string) {
    const m = /^(?:file|kitty-shell-cwd):\/\/([^/]*)(\/.*)$/.exec(data);
    if (!m) return;
    let path: string;
    try {
      path = decodeURIComponent(m[2]!);
    } catch {
      return;
    }
    this.setCwd(path, m[1]!.toLowerCase());
  }

  private setCwd(path: string, host: string | null) {
    if (!path.startsWith('/') || path.includes('\0') || path.length > 4096) return;
    if (host) {
      if (this.homeHost === null) this.homeHost = host;
      this.foreignHost = host !== this.homeHost && host !== 'localhost';
      if (this.foreignHost) return;
    }
    this.cwd = path;
  }

  // ── typed input ──

  private onData(data: string) {
    if (this.marks || isReport(data)) return;
    if (this.term.buffer.active.type !== 'normal') {
      this.resetTyped();
      return;
    }
    // A paste of several lines runs them one by one: none is read.
    const from = data.indexOf(PASTE_START);
    const to = from < 0 ? -1 : data.indexOf(PASTE_END, from);
    const pasted = from < 0 ? '' : data.slice(from + PASTE_START.length, to < 0 ? undefined : to);
    if (/[\r\n]/.test(pasted)) {
      this.resetTyped();
      this.typedBroken = true;
      return;
    }
    const enter = data.indexOf('\r');
    if (enter >= 0 && enter !== data.length - 1) {
      // Several lines in one chunk (sent before the prompt came back): none
      // is read; a part after the last Enter starts somewhere unknown.
      this.resetTyped();
      this.typedBroken = !data.endsWith('\r');
      return;
    }
    if (data === '\x03') {
      // Ctrl-C drops the line.
      this.resetTyped();
      return;
    }
    if (data === '\x04') {
      // Ctrl-D at an empty line ends the shell (or the interpreter).
      const empty = !this.typedStart || this.readTyped(this.typedStart, true) === '';
      if (empty && this.levels.length > 0) this.levels.pop();
      return;
    }
    if (!this.typedStart && !this.typedBroken) this.typedStart = this.startHere();
    if (enter === data.length - 1) {
      const start = this.typedStart;
      const broken = this.typedBroken;
      this.typedStart = null;
      this.typedBroken = false;
      if (!start || broken) {
        start?.marker.dispose();
        return;
      }
      this.pending?.start.marker.dispose();
      this.pending = { start, until: this.now() + ECHO_TIMEOUT_MS };
      // The echo may already be there (a local echo, a fast link).
      queueMicrotask(() => this.checkPending());
    }
  }

  private resetTyped() {
    this.typedStart?.marker.dispose();
    this.typedStart = null;
    this.typedBroken = false;
  }

  /** Once the shell has echoed the submitted line (a new line began after it), reads it. */
  checkPending() {
    const p = this.pending;
    if (!p) return;
    if (p.start.marker.isDisposed || this.now() > p.until) {
      this.dropPending();
      return;
    }
    const buf = this.term.buffer.normal;
    const read = readInput(buf, p.start, this.term.cols);
    if (!read) {
      this.dropPending();
      return;
    }
    const row = cursorRow(buf);
    if (row <= read.endRow) return; // not echoed yet
    const prompt = promptText(buf, p.start);
    this.dropPending();
    this.submitted(read.text, prompt, 'typed');
  }

  private dropPending() {
    this.pending?.start.marker.dispose();
    this.pending = null;
  }

  private readTyped(start: InputStart, trim: boolean): string | null {
    const read = readInput(this.term.buffer.normal, start, this.term.cols);
    return read ? (trim ? read.text.trim() : read.text) : null;
  }

  private startHere(): InputStart {
    return { marker: this.term.registerMarker(0), x: this.term.buffer.normal.cursorX };
  }

  // ── a submitted line ──

  private submitted(raw: string, prompt: string | null, source: WatchSource) {
    const line = raw.trim();
    if (!line) return;
    this.lastSource = source;
    // The shell's own prompt again: back at that level (a failed `ssh`, an
    // interpreter left with a key we did not see).
    if (prompt && distinctive(prompt)) {
      const back = this.levels.findIndex((l) => l.prompt === prompt);
      if (back >= 0) this.levels.splice(back);
    }
    if (EXIT_RE.test(line)) {
      if (this.levels.length > 0) this.levels.pop();
      return;
    }
    const nest = nesting(line);
    if (nest) {
      this.levels.push({ foreign: nest === 'foreign', prompt });
      this.nestOpen = source === 'marks';
      return;
    }
    if (this.paused) return;
    this.events.onCommand(line, this.cwd);
  }
}

/** Starts watching `term`; dispose the result with the terminal. */
export function watchCommands(term: Terminal, events: WatchEvents): CommandWatcher {
  return new CommandWatcher(term, events);
}

const ESC = '\x1b';

/**
 * Data xterm sends on its own, not typed: answers to the shell's queries
 * (cursor position, device attributes, modes, colours), focus and mouse
 * reports. A prompt that asks where the cursor is must not look like the
 * first key of a line.
 */
export function isReport(data: string): boolean {
  if (!data.startsWith(ESC)) return false;
  const body = data.slice(1);
  return (
    /^\[[0-9;?>]*[Rcnt]$/.test(body) || // CPR, DA1/DA2, DSR, window reports
    /^\[\?[0-9;]*\$y$/.test(body) || // DECRPM
    /^\[[IO]$/.test(body) || // focus in/out
    /^\[<[0-9;]+[Mm]$/.test(body) || // SGR mouse
    body.startsWith('[M') || // X10 mouse
    body.startsWith(']') || // OSC replies (colours)
    body.startsWith('P') // DCS replies (DECRQSS, XTGETTCAP)
  );
}

// ── reading the screen ──

function cursorRow(buf: IBuffer): number {
  return buf.baseY + buf.cursorY;
}

/**
 * The input from `start` to the end of its logical line (wrapped rows
 * joined). Null when the marker is gone.
 */
export function readInput(
  buf: IBuffer,
  start: InputStart,
  cols: number,
): { text: string; endRow: number } | null {
  const row = start.marker.line;
  if (start.marker.isDisposed || row < 0) return null;
  const rows: string[] = [];
  let r = row;
  for (;;) {
    const line = buf.getLine(r);
    if (!line) return null;
    const next = buf.getLine(r + 1);
    const wrapsOn = !!next?.isWrapped;
    // Rows that wrap on keep their trailing blanks: a space can sit in the last column.
    rows.push(line.translateToString(!wrapsOn, r === row ? start.x : 0));
    if (!wrapsOn || rows.length > 64) break;
    r += 1;
  }
  let text = rows.join('');
  // A right prompt (zsh RPROMPT) stays on the line after Enter, aligned to
  // the right edge: cut it when the last row reaches that edge after a gap.
  const last = buf.getLine(r)?.translateToString(true) ?? '';
  if (last.length >= cols - 2) {
    const gap = /\s{2,}\S[^\s]*(?:\s\S+){0,3}$/.exec(text);
    if (gap) text = text.slice(0, gap.index);
  }
  return { text, endRow: r };
}

function promptText(buf: IBuffer, start: InputStart): string | null {
  const row = start.marker.line;
  if (row < 0) return null;
  return buf.getLine(row)?.translateToString(true, 0, start.x) ?? null;
}

/** A prompt that tells shells apart (`user@host:/dir$ `), not a bare `$ `. */
function distinctive(prompt: string): boolean {
  return prompt.trim().length >= 4 && /[A-Za-z0-9]/.test(prompt);
}

/** `633;E` escapes: `\\` and `\xAB`. */
export function decode633(s: string): string {
  return s.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_m, all: string, hex?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : all,
  );
}

// ── going somewhere else and back ──

const EXIT_RE =
  /^(?:exit|logout|quit|bye|exit\(\)|quit\(\)|q\(\)|\\q|\.exit|\.quit|:q|:quit)(?:\s+-?\d+)?\s*;?$/;

const REMOTE = new Set([
  'ssh',
  'slogin',
  'autossh',
  'mosh',
  'telnet',
  'rlogin',
  'sftp',
  'ftp',
  'lftp',
  'nc',
  'ncat',
  'socat',
  'nsenter',
  'chroot',
  'unshare',
  'systemd-nspawn',
  'virsh',
]);
const SAME_HOST_SHELLS = new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'tcsh',
  'csh',
  'su',
  'newgrp',
]);
const REPLS = new Set([
  'python',
  'python2',
  'python3',
  'ipython',
  'ipython3',
  'node',
  'deno',
  'bun',
  'irb',
  'pry',
  'lua',
  'R',
  'ghci',
  'erl',
  'iex',
  'bc',
  'gdb',
  'psql',
  'mysql',
  'mariadb',
  'sqlite3',
  'redis-cli',
  'mongosh',
  'mongo',
  'cqlsh',
  'clickhouse-client',
  'php',
]);
/** Global options of docker/kubectl that take a separate value. */
const VALUED =
  /^(-n|-s|-c|-H|-l|--namespace|--context|--host|--server|--kubeconfig|--cluster|--user|--log-level|--config)$/;

/** Options of interpreters that run something and return. */
const ONE_SHOT = /^-(c|e|f|m|V|-command|-execute|-file|-eval|-version|-help)$/;

/**
 * Whether the line enters another machine/container/interpreter (`foreign`),
 * a shell of this host (`same`), or neither.
 */
export function nesting(line: string): 'foreign' | 'same' | null {
  const pipelines = parseLine(line);
  // Unreadable: it could be anything — be safe and treat `ssh …` text as remote.
  if (!pipelines) return /^\s*(?:sudo\s+)?(ssh|mosh|telnet)\b/.test(line) ? 'foreign' : null;
  let found: 'foreign' | 'same' | null = null;
  for (const p of pipelines) {
    const first = p.commands[0];
    if (!first || first.words.length === 0) continue;
    const sudoShell = sudoInteractive(first.words.map((w) => w.text));
    if (sudoShell) {
      found ??= 'same';
      continue;
    }
    const cmd = unwrap(first) ?? {
      name: first.words[0]!.text.slice(first.words[0]!.text.lastIndexOf('/') + 1),
      args: first.words.slice(1).map((w) => w.text),
    };
    const kind = nestingOf(cmd.name, cmd.args);
    if (kind === 'foreign') return 'foreign';
    if (kind === 'same') found ??= 'same';
  }
  return found;
}

/** `sudo -i`, `sudo -s`, `sudo su`, `sudo bash`: a root shell on this host. */
function sudoInteractive(words: string[]): boolean {
  if (words[0] !== 'sudo' && words[0] !== 'doas') return false;
  const rest = words.slice(1);
  const opts = rest.filter((w) => w.startsWith('-'));
  const ops = rest.filter((w) => !w.startsWith('-'));
  if (ops.length === 0)
    return opts.some((o) => /^-[a-zA-Z]*[is]/.test(o) || o === '--login' || o === '--shell');
  return false;
}

function nestingOf(name: string, args: string[]): 'foreign' | 'same' | null {
  const operands = args.filter((a) => !a.startsWith('-'));
  if (REMOTE.has(name)) return 'foreign';
  if (
    name === 'docker' ||
    name === 'podman' ||
    name === 'nerdctl' ||
    name === 'kubectl' ||
    name === 'oc'
  ) {
    // The first word that is neither an option nor an option's value.
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += VALUED.test(args[i]!) ? 2 : 1;
    let verb = args[i];
    let rest = args.slice(i + 1);
    if (verb === 'container' || verb === 'compose') {
      const j = rest.findIndex((a) => !a.startsWith('-'));
      if (verb === 'compose') {
        // `compose exec` has a TTY by default.
        verb = rest[j];
        return verb === 'exec' || verb === 'run' || verb === 'attach' ? 'foreign' : null;
      }
      verb = rest[j];
      rest = rest.slice(j + 1);
    }
    if (verb === 'attach') return 'foreign';
    if (verb === 'exec' || verb === 'run' || verb === 'debug') {
      const tty = rest.some(
        (a) =>
          /^-[a-zA-Z]*[it]/.test(a) || a === '--interactive' || a === '--tty' || a === '--stdin',
      );
      return tty ? 'foreign' : null;
    }
    return null;
  }
  if (name === 'docker-compose') {
    const verb = args.find((a) => !a.startsWith('-'));
    return verb === 'exec' || verb === 'run' || verb === 'attach' ? 'foreign' : null;
  }
  if (['lxc', 'incus'].includes(name))
    return ['exec', 'shell', 'console'].includes(operands[0] ?? '') ? 'foreign' : null;
  if (name === 'machinectl')
    return ['shell', 'login'].includes(operands[0] ?? '') ? 'foreign' : null;
  if (name === 'vagrant' || name === 'multipass')
    return ['ssh', 'shell'].includes(operands[0] ?? '') ? 'foreign' : null;
  if (['toolbox', 'distrobox'].includes(name)) return operands[0] === 'enter' ? 'foreign' : null;
  if (name === 'gcloud' && args.includes('ssh')) return 'foreign';
  if (name === 'aws' && args.includes('start-session')) return 'foreign';
  if (REPLS.has(name)) {
    if (args.some((a) => ONE_SHOT.test(a))) return null;
    if (name === 'php') return args.includes('-a') ? 'foreign' : null;
    if (args.includes('-i')) return 'foreign';
    if (name === 'sqlite3') return operands.length <= 1 ? 'foreign' : null;
    if (
      ['psql', 'mysql', 'mariadb', 'mongosh', 'mongo', 'cqlsh', 'clickhouse-client'].includes(name)
    )
      return operands.length <= 2 ? 'foreign' : null;
    if (name === 'redis-cli') {
      // Its command comes as operands; option values (`-h host`) are not one.
      const ops = args.filter(
        (a, k) => !a.startsWith('-') && !/^-[hpanu]$/.test(args[k - 1] ?? ''),
      );
      return ops.length === 0 ? 'foreign' : null;
    }
    return operands.length === 0 ? 'foreign' : null;
  }
  if (SAME_HOST_SHELLS.has(name)) {
    if (name === 'su') return args.includes('-c') || args.includes('--command') ? null : 'same';
    if (args.some((a) => a === '-c')) return null;
    return operands.length === 0 ? 'same' : null;
  }
  return null;
}
