/**
 * asciicast v2 recordings generated in code for mock mode: a shell session
 * with colours, `ls`, a `top`-like full-screen redraw, a long idle gap, a
 * `sudo` password prompt (with keystrokes when input is recorded), a resize,
 * markers. What is typed and printed comes from `teamAdmin.casts` of
 * seed.json (a list of steps per script); this file only plays the steps.
 * Deterministic for a given seed, so tests can rely on them.
 */

import { SEED_FILE } from './seed-file';

/** A script name: a key of `teamAdmin.casts` (`ops`, `qa`, `sftp`, `exec`, `short`). */
export type CastScript = string;

/**
 * One step of a script. Text may carry colour markup: `{1;32|text}` is
 * `ESC[1;32m text ESC[0m`.
 */
export interface CastStep {
  /** Output, after `delay` seconds. */
  out?: string;
  delay?: number;
  /** The shell prompt `user@host:<cwd>$ `. */
  prompt?: string;
  /** A command typed key by key (echoed), Enter at the end. */
  type?: string;
  /** Output lines, `step` seconds apart (default 0.01). */
  lines?: string[];
  step?: number;
  wait?: number;
  /** `<cols>x<rows>` */
  resize?: string;
  marker?: string;
  /** Keys typed without echo (a password), `after` seconds after the prompt. */
  secret?: string;
  after?: number;
  /** A `top`-like full-screen view redrawn `frames` times. */
  top?: { frames: number; user: string; procs: string[] };
  /** A progress bar counting to `progress`, `width` cells wide. */
  progress?: number;
  width?: number;
}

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
/** `{1;32|text}` → coloured text. */
const markup = (text: string) => text.replace(/\{([0-9;]+)\|([^{}]*)\}/g, (_, c, t) => color(c, t));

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

  resize(size: string) {
    this.push('r', size);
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

  /** Keys that the terminal does not echo: only in the input track. */
  secret(keys: string, after: number) {
    this.wait(after);
    for (const ch of keys) {
      this.wait(0.08 + this.rnd() * 0.1);
      this.input(ch);
    }
    return this.input('\r');
  }

  lines_(text: string[], step = 0.01) {
    for (const line of text) this.out(`${line}\r\n`, step);
    return this;
  }

  text() {
    return `${this.lines.join('\n')}\n`;
  }
}

function top(w: CastWriter, { frames, user, procs }: NonNullable<CastStep['top']>) {
  w.type('top');
  w.out(`${ESC}[?1049h${ESC}[?25l`, 0.1);
  for (let f = 0; f < frames; f += 1) {
    const load = (0.3 + w.rnd() * 0.5).toFixed(2);
    const rows = procs.map((name, i) => {
      const cpu = (w.rnd() * (i === 0 ? 60 : 8)).toFixed(1).padStart(5);
      const mem = (1 + w.rnd() * 9).toFixed(1).padStart(5);
      const pid = String(1200 + i * 337).padStart(5);
      const line = `${pid} ${user.padEnd(8)}  20   0  ${String(800 + i * 91).padStart(6)}m ${String(120 + i * 13).padStart(6)}m ${cpu} ${mem}   ${String(12 + i).padStart(3)}:${String(f * 7 + i).padStart(2, '0')}.4 ${name}`;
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

function progress(w: CastWriter, total: number, width: number) {
  for (let i = 1; i <= total; i += 1) {
    const bar = '#'.repeat(Math.round((i / total) * width)).padEnd(width, '.');
    w.out(`\r[${bar}] ${String(i).padStart(2)}/${total}`, 0.15 + w.rnd() * 0.3);
  }
}

function play(w: CastWriter, step: CastStep) {
  if (step.out !== undefined) w.out(markup(step.out), step.delay ?? 0);
  else if (step.prompt !== undefined) w.prompt(step.prompt);
  else if (step.type !== undefined) w.type(step.type);
  else if (step.lines !== undefined) w.lines_(step.lines.map(markup), step.step);
  else if (step.wait !== undefined) w.wait(step.wait);
  else if (step.resize !== undefined) w.resize(step.resize);
  else if (step.marker !== undefined) w.marker(step.marker);
  else if (step.secret !== undefined) w.secret(step.secret, step.after ?? 0);
  else if (step.top !== undefined) top(w, step.top);
  else if (step.progress !== undefined) progress(w, step.progress, step.width ?? 30);
}

/** A generated cast: the file text and its duration in seconds. */
export function generateCast(spec: CastSpec): { text: string; duration: number } {
  const steps = SEED_FILE.casts[spec.script];
  if (!steps) throw new Error(`seed.json: no cast script «${spec.script}»`);
  const w = new CastWriter(spec);
  for (const step of steps) play(w, step);
  const text = w.text();
  const last = text.trimEnd().split('\n').pop() ?? '[0]';
  const duration = Number((JSON.parse(last) as [number])[0]) || 0;
  return { text, duration };
}
