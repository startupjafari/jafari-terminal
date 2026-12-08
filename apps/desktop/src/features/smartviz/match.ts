import type { SectionIntent } from '../server/navigate';
import { parseLine, type SimpleCommand } from './lexer';

/**
 * Smart Command Visualization matcher (ТЗ §23, ADR-0031): from one submitted
 * command line to the section that shows the same thing from structured
 * sources. Strict: the command word and its subcommand/flags decide; the
 * terminal output is never looked at, the line is never changed or run
 * again. Whatever is not certain (an expansion, a glob, a relative path with
 * no known directory, an option that points the tool elsewhere — another
 * Docker host, kubeconfig, systemd user manager) gives no suggestion.
 * Aliases are not resolved: `ll`, `k get pods` stay unknown.
 */

/** What the user can mute («не предлагать для этой команды»). */
export const VIZ_KINDS = [
  'docker.ps',
  'docker.images',
  'docker.stats',
  'docker.logs',
  'docker.container',
  'docker.volumes',
  'docker.networks',
  'docker.compose',
  'docker.df',
  'proc.top',
  'proc.ps',
  'mem.free',
  'disk.df',
  'disk.du',
  'files.ls',
  'net.ports',
  'net.ip',
  'svc.list',
  'svc.unit',
  'sched.timers',
  'sched.cron',
  'logs.journal',
  'logs.tail',
  'git.diff',
  'git.log',
  'git.status',
  'certs.file',
  'certs.remote',
  'k8s.get',
  'k8s.logs',
  'fw.rules',
  'pkg.list',
] as const;

export type VizKind = (typeof VIZ_KINDS)[number];

/** A typical command of each kind, shown beside its name in the settings. */
export const VIZ_EXAMPLES: Record<VizKind, string> = {
  'docker.ps': 'docker ps',
  'docker.images': 'docker images',
  'docker.stats': 'docker stats',
  'docker.logs': 'docker logs',
  'docker.container': 'docker container inspect',
  'docker.volumes': 'docker volume ls',
  'docker.networks': 'docker network ls',
  'docker.compose': 'docker compose ps',
  'docker.df': 'docker system df',
  'proc.top': 'htop / top',
  'proc.ps': 'ps aux',
  'mem.free': 'free -h',
  'disk.df': 'df -h',
  'disk.du': 'du -sh',
  'files.ls': 'ls -la',
  'net.ports': 'ss -tulpn',
  'net.ip': 'ip addr',
  'svc.list': 'systemctl list-units',
  'svc.unit': 'systemctl status',
  'sched.timers': 'systemctl list-timers',
  'sched.cron': 'crontab -l',
  'logs.journal': 'journalctl -f',
  'logs.tail': 'tail -f',
  'git.diff': 'git diff',
  'git.log': 'git log',
  'git.status': 'git status',
  'certs.file': 'openssl x509 -in',
  'certs.remote': 'openssl s_client -connect',
  'k8s.get': 'kubectl get',
  'k8s.logs': 'kubectl logs',
  'fw.rules': 'ufw status / iptables -L',
  'pkg.list': 'dpkg -l / apt list',
};

export function isVizKind(v: string): v is VizKind {
  return (VIZ_KINDS as readonly string[]).includes(v);
}

export interface VizSuggestion {
  kind: VizKind;
  intent: SectionIntent;
  /** What exactly opens (a path, unit, container…), shown in the chip; null when the kind says it all. */
  detail: string | null;
}

export interface MatchContext {
  /** The shell's working directory when it is known for sure (OSC 7); else null. */
  cwd: string | null;
}

/** The suggestion for a submitted command line, or null. */
export function matchCommandLine(line: string, ctx: MatchContext): VizSuggestion | null {
  if (line.length > 4096) return null;
  const pipelines = parseLine(line);
  if (!pipelines) return null;
  let cwd = ctx.cwd;
  for (let i = 0; i < pipelines.length; i++) {
    const p = pipelines[i]!;
    const first = p.commands[0];
    if (!first) continue;
    const cmd = unwrap(first);
    if (cmd && (cmd.name === 'cd' || cmd.name === 'pushd' || cmd.name === 'popd')) {
      // A `cd` counts only when the next step runs just if it worked (`&&`).
      const next = pipelines[i + 1];
      const target = cmd.name === 'popd' || cmd.args.length !== 1 ? null : cmd.args[0]!;
      cwd =
        p.commands.length === 1 && next?.op === '&&' && target && !target.startsWith('-')
          ? resolvePath(target, cwd)
          : null;
      continue;
    }
    const s = cmd ? matchCommand(cmd, cwd) : null;
    if (s) return s;
    // Anything else may have changed the directory too (`source`, a
    // function, an alias of `cd`): later steps get no directory.
    cwd = null;
  }
  return null;
}

/** The command after its prefixes (`sudo`, `env`, `time` …) and assignments. */
export interface Unwrapped {
  name: string;
  args: string[];
}

/**
 * Variables that point a tool somewhere else than the server's defaults:
 * the section would show other data than the command did.
 */
const RETARGETING_ENV = /^(DOCKER_|KUBE|GIT_|SYSTEMD_|JOURNAL|PATH$|HOME$|LD_|COMPOSE_)/;

/** Prefix commands: options taking an argument; `reject` options make the line uncertain. */
interface WrapperSpec {
  withArg: string;
  longArg?: string[];
  /** Short options that make the line uncertain. */
  reject?: string;
  /** Long options that make the line uncertain. */
  rejectLong?: string[];
}

const WRAPPERS: Record<string, WrapperSpec> = {
  sudo: {
    withArg: 'ugCDprtUT',
    longArg: [
      'user',
      'group',
      'close-from',
      'chdir',
      'prompt',
      'role',
      'type',
      'other-user',
      'command-timeout',
    ],
    reject: 'hDelvKV',
    // Another directory, host, or only listing/validating rights.
    rejectLong: ['chdir', 'host', 'edit', 'list', 'validate', 'help', 'version'],
  },
  doas: { withArg: 'u', reject: 'C' },
  time: { withArg: 'fo', longArg: ['format', 'output'] },
  nice: { withArg: 'n', longArg: ['adjustment'] },
  ionice: { withArg: 'cn', longArg: ['class', 'classdata'], reject: 'pPu' },
  nohup: { withArg: '' },
  stdbuf: { withArg: 'ioe', longArg: ['input', 'output', 'error'] },
  watch: {
    withArg: 'nq',
    longArg: ['interval', 'equexit'],
  },
  exec: { withArg: 'a', reject: '' },
  command: { withArg: '', reject: 'vV' },
  builtin: { withArg: '' },
  nocorrect: { withArg: '' },
  noglob: { withArg: '' },
};

export function unwrap(c: SimpleCommand): Unwrapped | null {
  if (c.words.some((w) => w.dynamic || w.glob || w.tilde)) return null;
  if (c.assigns.some((a) => RETARGETING_ENV.test(a.name))) return null;
  let words = c.words.map((w) => w.text);
  for (let guard = 0; guard < 8 && words.length > 0; guard++) {
    const name = commandName(words[0]!);
    if (name === null) return null;
    if (name === 'env') {
      const rest = skipEnv(words.slice(1));
      if (!rest) return null;
      words = rest;
      continue;
    }
    if (name === 'timeout') {
      const o = skipOptions(words.slice(1), { withArg: 'sk', longArg: ['signal', 'kill-after'] });
      // The duration, then the command.
      if (!o || o.length < 2) return null;
      words = o.slice(1);
      continue;
    }
    const w = WRAPPERS[name];
    if (w) {
      const rest = skipOptions(words.slice(1), w);
      if (!rest || rest.length === 0) return null;
      // `watch 'docker ps'`: watch runs its one argument through `sh -c`.
      if (name === 'watch' && rest.length === 1 && rest[0]!.includes(' ')) {
        const inner = parseLine(rest[0]!);
        const only = inner?.length === 1 ? inner[0]!.commands[0] : undefined;
        if (!only || inner![0]!.commands.length !== 1) return null;
        return unwrap(only);
      }
      words = rest;
      continue;
    }
    return { name, args: words.slice(1) };
  }
  return null;
}

/**
 * The command name of a word: plain names as is, absolute paths by their
 * last part (`/usr/bin/docker`); relative paths (`./docker`) are someone
 * else's program.
 */
function commandName(word: string): string | null {
  if (word.startsWith('/')) {
    const base = word.slice(word.lastIndexOf('/') + 1);
    return base || null;
  }
  if (word.includes('/') || word === '') return null;
  return word;
}

/** `env [-i] [-u NAME] [NAME=value]… cmd` → `cmd …`. */
function skipEnv(words: string[]): string[] | null {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (w === '-i' || w === '--ignore-environment' || w === '-0' || w === '--null') i += 1;
    else if (w === '-u' || w === '--unset') i += 2;
    else if (w.startsWith('--unset=')) i += 1;
    else if (w === '--') {
      i += 1;
      break;
    } else if (w.startsWith('-'))
      return null; // -C (chdir), -S (split) …
    else break;
  }
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
    if (RETARGETING_ENV.test(words[i]!.slice(0, words[i]!.indexOf('=')))) return null;
    i += 1;
  }
  return i < words.length ? words.slice(i) : null;
}

/** Skips a prefix command's options; null when one of them makes the line uncertain. */
function skipOptions(words: string[], spec: WrapperSpec): string[] | null {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (w === '--') return words.slice(i + 1);
    if (!w.startsWith('-') || w === '-') break;
    if (w.startsWith('--')) {
      const [name, value] = splitLong(w);
      if (spec.rejectLong?.includes(name)) return null;
      i += 1;
      if (value === null && spec.longArg?.includes(name)) i += 1;
      continue;
    }
    // -abc / -n5 / -n 5
    let consumed = 1;
    for (let k = 1; k < w.length; k++) {
      const ch = w[k]!;
      if (spec.reject?.includes(ch)) return null;
      if (spec.withArg.includes(ch)) {
        if (k === w.length - 1) consumed = 2;
        break;
      }
    }
    i += consumed;
  }
  return i <= words.length ? words.slice(i) : null;
}

function splitLong(w: string): [string, string | null] {
  const eq = w.indexOf('=');
  return eq < 0 ? [w.slice(2), null] : [w.slice(2, eq), w.slice(eq + 1)];
}

// ── options of the matched commands ──

interface OptSpec {
  /** Short options that take an argument. */
  short?: string;
  /** Long options (without `--`) that take an argument. */
  long?: string[];
  /** Single-dash long options taking an argument (`kubectl -n` is short; `openssl -in`). */
  single?: string[];
}

interface Opts {
  /** Every option seen: short as one letter, long without dashes → its value or true. */
  flags: Map<string, string | true>;
  /** Every value of options given more than once (`-u a -u b`). */
  multi: Map<string, string[]>;
  operands: string[];
}

function scan(args: string[], spec: OptSpec = {}): Opts {
  const flags = new Map<string, string | true>();
  const multi = new Map<string, string[]>();
  const operands: string[] = [];
  const set = (k: string, v: string | true) => {
    flags.set(k, v);
    if (typeof v === 'string') multi.set(k, [...(multi.get(k) ?? []), v]);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [name, value] = splitLong(a);
      if (value !== null) set(name, value);
      else if (spec.long?.includes(name) && takesNext(args[i + 1])) set(name, args[++i]!);
      else set(name, true);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (spec.single) {
        const name = a.slice(1);
        if (spec.single.includes(name)) {
          if (takesNext(args[i + 1])) set(name, args[++i]!);
          else set(name, true);
          continue;
        }
      }
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]!;
        if (spec.short?.includes(ch)) {
          const rest = a.slice(k + 1).replace(/^=/, '');
          if (rest) set(ch, rest);
          else if (takesNext(args[i + 1])) set(ch, args[++i]!);
          else set(ch, true);
          break;
        }
        set(ch, true);
      }
      continue;
    }
    operands.push(a);
  }
  return { flags, multi, operands };
}

/**
 * Whether the next word is an option's value. One that looks like an option
 * is not taken: `journalctl -n -f` is two options (`-n` has a default).
 */
const takesNext = (next: string | undefined) =>
  next !== undefined && !(next.startsWith('-') && next.length > 1);

const has = (o: Opts, ...names: string[]) => names.some((n) => o.flags.has(n));
const val = (o: Opts, ...names: string[]): string | null => {
  for (const n of names) {
    const v = o.flags.get(n);
    if (typeof v === 'string') return v;
  }
  return null;
};

// ── paths ──

/** `p` made absolute against `cwd` and normalised; null when that is unknown. */
export function resolvePath(p: string, cwd: string | null): string | null {
  if (p === '' || p.includes('\0')) return null;
  if (p.startsWith('/')) return normalizePath(p);
  if (!cwd || !cwd.startsWith('/')) return null;
  return normalizePath(`${cwd}/${p}`);
}

export function normalizePath(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

function parentOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

// ── names ──

const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNIT_RE = /^[A-Za-z0-9:_.\\@-]{1,255}$/;
const UNIT_SUFFIX = /\.(service|socket|timer|target|mount|automount|path|slice|scope|device|swap)$/;
const DNS_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/;

/** A unit as systemd reads it: no suffix means `.service`. */
export function unitName(u: string): string | null {
  if (!UNIT_RE.test(u) || /^[0-9]+$/.test(u)) return null;
  return UNIT_SUFFIX.test(u) ? u : `${u}.service`;
}

// ── commands ──

type Matcher = (args: string[], cwd: string | null, name: string) => VizSuggestion | null;

const s = (kind: VizKind, intent: SectionIntent, detail: string | null = null): VizSuggestion => ({
  kind,
  intent,
  detail,
});

function matchCommand(cmd: Unwrapped, cwd: string | null): VizSuggestion | null {
  const m = MATCHERS[cmd.name];
  return m ? m(cmd.args, cwd, cmd.name) : null;
}

const docker: Matcher = (args) => {
  // Global options come before the subcommand.
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    const [long] = a.startsWith('--') ? splitLong(a) : [a.slice(1)];
    // Another daemon or context: the section would show this server's own.
    if (['-H', '-c'].includes(a) || ['host', 'context'].includes(long)) return null;
    if (a === '-v' || long === 'version' || a === '-h' || long === 'help') return null;
    const withArg = ['log-level', 'config', 'tlscacert', 'tlscert', 'tlskey'];
    i += a === '-l' || (withArg.includes(long) && !a.includes('=')) ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return null;
  if (sub === 'compose') return compose(rest);
  if (sub === 'container') return dockerContainer(rest, true);
  if (sub === 'image') return ['ls', 'list'].includes(rest[0] ?? '') ? images() : null;
  if (sub === 'volume')
    return ['ls', 'list'].includes(rest[0] ?? '')
      ? s('docker.volumes', { section: 'docker', tab: 'volumes' })
      : null;
  if (sub === 'network')
    return ['ls', 'list'].includes(rest[0] ?? '')
      ? s('docker.networks', { section: 'docker', tab: 'networks' })
      : null;
  if (sub === 'system')
    return rest[0] === 'df' ? s('docker.df', { section: 'docker', tab: 'cleanup' }) : null;
  return dockerContainer([sub, ...rest], false);
};

const images = () => s('docker.images', { section: 'docker', tab: 'images' });

/** `docker ps|images|stats|logs|top` and their `docker container …` forms. */
function dockerContainer(args: string[], containerForm: boolean): VizSuggestion | null {
  const [verb, ...rest] = args;
  switch (verb) {
    case 'ps':
    case 'ls':
    case 'list': {
      scan(rest, { short: 'fn', long: ['filter', 'format', 'last'] });
      return s('docker.ps', { section: 'docker', tab: 'containers' });
    }
    case 'images':
      return images();
    case 'stats': {
      const o = scan(rest, { long: ['format'] });
      const one = o.operands.length === 1 ? o.operands[0]! : null;
      if (one !== null && !CONTAINER_RE.test(one)) return null;
      return s(
        'docker.stats',
        one
          ? { section: 'docker', tab: 'containers', stats: true, container: one }
          : { section: 'docker', tab: 'containers', stats: true },
        one,
      );
    }
    case 'logs': {
      const o = scan(rest, { short: 'n', long: ['since', 'until', 'tail'] });
      const c = o.operands[0];
      if (o.operands.length !== 1 || !c || !CONTAINER_RE.test(c)) return null;
      return s('docker.logs', { section: 'logs', source: { type: 'container', id: c } }, c);
    }
    case 'inspect':
    case 'top':
    case 'port': {
      // `docker inspect x` may name an image or a volume: only `container inspect`.
      if (verb === 'inspect' && !containerForm) return null;
      const o = scan(rest, { short: 'f', long: ['format', 'type'] });
      const c = o.operands[0];
      if (!c || !CONTAINER_RE.test(c) || (verb === 'inspect' && o.operands.length !== 1))
        return null;
      return s('docker.container', { section: 'docker', tab: 'containers', container: c }, c);
    }
  }
  return null;
}

function compose(args: string[]): VizSuggestion | null {
  const o = scan(args, {
    short: 'fp',
    long: [
      'file',
      'project-name',
      'project-directory',
      'env-file',
      'profile',
      'ansi',
      'progress',
      'parallel',
    ],
  });
  if (has(o, 'H', 'host', 'context')) return null;
  const verb = o.operands[0];
  return verb === 'ps' || verb === 'ls'
    ? s('docker.compose', { section: 'docker', tab: 'compose' })
    : null;
}

const top: Matcher = (args, _cwd, name) => {
  const o = scan(args, {
    short: name === 'top' ? 'dnopuUwE' : name === 'htop' ? 'dpsuF' : '',
    long: ['delay', 'pid', 'sort-key', 'user', 'filter'],
  });
  const pidArg = val(o, 'p', 'pid');
  const pid = pidArg && /^[0-9]{1,9}$/.test(pidArg) ? Number(pidArg) : null;
  const key = (val(o, 'o', 's', 'sort-key') ?? '').toUpperCase();
  const sort = /MEM|RES/.test(key) ? 'memory' : /CPU/.test(key) ? 'cpu' : undefined;
  return s(
    'proc.top',
    {
      section: 'processes',
      ...(pid !== null ? { pid } : {}),
      ...(sort ? { sort } : {}),
    },
    pid !== null ? `PID ${pid}` : null,
  );
};

const ps: Matcher = (args) => {
  const o = scan(args, { short: 'pCoOuUgGtq', long: ['pid', 'format', 'sort', 'user'] });
  const pidArg = val(o, 'p', 'pid', 'q');
  if (pidArg !== null) {
    if (!/^[0-9]{1,9}$/.test(pidArg)) return null;
    const pid = Number(pidArg);
    return s('proc.ps', { section: 'processes', pid }, `PID ${pid}`);
  }
  // Every process: -e / -A, or BSD `ax`/`aux`; plain `ps` lists the shell's own.
  const bsd = o.operands.length === 1 && /^[a-zA-Z]+$/.test(o.operands[0]!) ? o.operands[0]! : '';
  const all = has(o, 'e', 'A') || (bsd.includes('a') && bsd.includes('x'));
  if (!all || (o.operands.length > 0 && !bsd)) return null;
  return s('proc.ps', { section: 'processes' });
};

const free: Matcher = () => s('mem.free', { section: 'overview' });

const df: Matcher = () => s('disk.df', { section: 'storage', tab: 'overview' });

const du: Matcher = (args, cwd, name) => {
  const o = scan(args, {
    short: 'dBtX',
    long: [
      'max-depth',
      'block-size',
      'threshold',
      'exclude',
      'exclude-from',
      'files0-from',
      'time-style',
    ],
  });
  // `ncdu -f file` reads an exported scan, not the disk.
  if (o.operands.length > 1 || (name === 'ncdu' && has(o, 'f'))) return null;
  const path = resolvePath(o.operands[0] ?? '.', cwd);
  if (!path) return null;
  return s('disk.du', { section: 'storage', tab: 'analyze', path }, path);
};

const ls: Matcher = (args, cwd) => {
  const o = scan(args, {
    short: 'ITw',
    long: [
      'ignore',
      'hide',
      'tabsize',
      'width',
      'block-size',
      'format',
      'indicator-style',
      'quoting-style',
      'sort',
      'time',
      'time-style',
    ],
  });
  // The table's «ls -la»: a long listing. Plain `ls` is too common to nag about.
  const long =
    has(o, 'l', 'n', 'g', 'o') || val(o, 'format') === 'long' || val(o, 'format') === 'verbose';
  if (!long || o.operands.length > 1) return null;
  const path = resolvePath(o.operands[0] ?? '.', cwd);
  if (!path) return null;
  // `-d`: the entry itself, not its contents — its folder with it selected.
  if (has(o, 'd', 'directory') && path !== '/') {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return s('files.ls', { section: 'files', path: parentOf(path), select: name }, path);
  }
  return s('files.ls', { section: 'files', path }, path);
};

const ports = (port?: number): VizSuggestion =>
  s(
    'net.ports',
    port ? { section: 'network', tab: 'ports', port } : { section: 'network', tab: 'ports' },
    port ? `:${port}` : null,
  );

const ss: Matcher = (args) => {
  const o = scan(args, { short: 'NfAF', long: ['net', 'family', 'query', 'filter'] });
  // Another network namespace: not what the section reads.
  if (has(o, 'N', 'net')) return null;
  return ports();
};

const netstat: Matcher = (args) => {
  const o = scan(args, { short: '' });
  if (has(o, 'r', 'route', 'i', 'interfaces'))
    return s('net.ip', { section: 'network', tab: 'overview' });
  return ports();
};

const lsof: Matcher = (args) => {
  const o = scan(args, { short: 'iupcdg' });
  if (!o.flags.has('i')) return null;
  const spec = val(o, 'i');
  if (spec === null) return ports();
  const m = /:([0-9]{1,5})$/.exec(spec);
  const port = m ? Number(m[1]) : null;
  return port !== null && port > 0 && port < 65536 ? ports(port) : ports();
};

/** `ip` takes any prefix of its objects and commands (`ip a`, `ip ro`). */
const prefixOf = (word: string, full: string, min = 1) =>
  word.length >= min && full.startsWith(word);

const ip: Matcher = (args) => {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!.replace(/^--?/, '');
    // Another namespace or a batch file: not what the section reads.
    if (['n', 'netns', 'b', 'batch', 'force'].includes(a)) return null;
    i += ['f', 'family', 'rc', 'rcvbuf', 'l', 'loops'].includes(a) ? 2 : 1;
  }
  const obj = args[i] ?? '';
  const verb = args[i + 1];
  // `ip a`, `ip addr`, `ip l`, `ip ro` …; `ip n` (neighbours), `ip netns` are not read.
  if (!['address', 'link', 'route'].some((full) => prefixOf(obj, full))) return null;
  if (verb !== undefined && !['show', 'list', 'ls', 'lst', 'get', 'sh', 's', 'l'].includes(verb))
    return null;
  return s('net.ip', { section: 'network', tab: 'overview' });
};

const ifconfig: Matcher = (args) => {
  const o = scan(args);
  // `ifconfig eth0 up` changes the interface; plain listing only.
  if (o.operands.length > 1) return null;
  return s('net.ip', { section: 'network', tab: 'overview' });
};

const LIST_VERBS = [
  'list-units',
  'list-unit-files',
  'list-sockets',
  'list-dependencies',
  'list-automounts',
  'list-paths',
];
const UNIT_VERBS = [
  'status',
  'show',
  'cat',
  'is-active',
  'is-enabled',
  'is-failed',
  'start',
  'stop',
  'restart',
  'reload',
  'try-restart',
  'reload-or-restart',
  'try-reload-or-restart',
  'enable',
  'disable',
  'reenable',
  'mask',
  'unmask',
  'edit',
  'kill',
];

const systemctl: Matcher = (args) => {
  const o = scan(args, {
    short: 'tpPnosHM',
    long: [
      'type',
      'state',
      'property',
      'lines',
      'output',
      'signal',
      'kill-whom',
      'host',
      'machine',
      'root',
      'image',
      'what',
      'job-mode',
      'when',
    ],
  });
  // The user manager, another host/machine/root: not what the section shows.
  if (has(o, 'user', 'global', 'H', 'host', 'M', 'machine', 'root', 'image')) return null;
  const [verb, ...units] = o.operands;
  const type = val(o, 't', 'type');
  if (verb === undefined || LIST_VERBS.includes(verb)) {
    if (type === 'timer') return s('sched.timers', { section: 'scheduler', tab: 'timers' });
    return s('svc.list', { section: 'services' });
  }
  if (verb === 'list-timers') return s('sched.timers', { section: 'scheduler', tab: 'timers' });
  if (!UNIT_VERBS.includes(verb)) return null;
  if (units.length === 1) {
    const unit = unitName(units[0]!);
    if (unit) return s('svc.unit', { section: 'services', unit }, unit);
    return null;
  }
  return units.length === 0 && verb === 'status' ? s('svc.list', { section: 'services' }) : null;
};

const journalctl: Matcher = (args) => {
  const o = scan(args, {
    short: 'unpSUotgDMFc',
    long: [
      'unit',
      'user-unit',
      'lines',
      'priority',
      'since',
      'until',
      'output',
      'identifier',
      'grep',
      'directory',
      'file',
      'machine',
      'field',
      'cursor',
      'after-cursor',
      'root',
      'image',
      'namespace',
      'facility',
      'output-fields',
      'boot',
    ],
  });
  // Another journal (a directory, a file, a machine, the user's), or the
  // kernel ring only: the viewer's «journal» source is the system journal.
  if (
    has(
      o,
      'D',
      'directory',
      'file',
      'M',
      'machine',
      'root',
      'image',
      'namespace',
      'user',
      'm',
      'merge',
    )
  )
    return null;
  if (has(o, 'k', 'dmesg', 'user-unit', 'F', 'field', 'list-boots', 'disk-usage', 'vacuum-size'))
    return null;
  const units = [...(o.multi.get('u') ?? []), ...(o.multi.get('unit') ?? [])];
  for (const op of o.operands) {
    const m = /^_SYSTEMD_UNIT=(.+)$/.exec(op);
    if (!m) return null; // other field matches narrow it in ways the viewer does not
    units.push(m[1]!);
  }
  if (units.length > 1) return null;
  if (units.length === 1) {
    const unit = unitName(units[0]!);
    if (!unit) return null;
    return s('logs.journal', { section: 'logs', source: { type: 'journal', unit } }, unit);
  }
  return s('logs.journal', { section: 'logs', source: { type: 'journal', unit: null } });
};

const tail: Matcher = (args, cwd) => {
  const o = scan(args, {
    short: 'ncs',
    long: ['lines', 'bytes', 'sleep-interval', 'pid', 'max-unchanged-stats'],
  });
  const follow = has(o, 'f', 'F') || o.flags.has('follow');
  if (!follow || o.operands.length !== 1) return null;
  const path = resolvePath(o.operands[0]!, cwd);
  if (!path) return null;
  return s('logs.tail', { section: 'logs', source: { type: 'file', path } }, path);
};

const git: Matcher = (args, cwd) => {
  let dir: string | null = cwd;
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if (a === '-C') {
      const d = args[i + 1];
      if (d === undefined) return null;
      dir = resolvePath(d, dir);
      if (!dir) return null;
      i += 2;
      continue;
    }
    if (a === '-c') {
      i += 2;
      continue;
    }
    // Another repository or work tree than the directory says.
    if (/^--(git-dir|work-tree|namespace|bare|exec-path)/.test(a)) return null;
    i += 1;
  }
  const sub = args[i];
  const view =
    sub === 'diff'
      ? ('diff' as const)
      : sub === 'log' || sub === 'show' || sub === 'shortlog'
        ? ('log' as const)
        : sub === 'status'
          ? ('changes' as const)
          : null;
  if (!view) return null;
  const kind: VizKind = view === 'diff' ? 'git.diff' : view === 'log' ? 'git.log' : 'git.status';
  // The repository is the directory the command ran in (any folder of the
  // work tree); unknown — the section with its own repository choice.
  return s(kind, dir ? { section: 'git', repo: dir, view } : { section: 'git', view }, dir);
};

const openssl: Matcher = (args, cwd) => {
  const [sub, ...rest] = args;
  if (sub === 'x509') {
    const o = scan(rest, {
      single: [
        'in',
        'inform',
        'out',
        'outform',
        'passin',
        'nameopt',
        'certopt',
        'checkend',
        'CA',
        'CAkey',
        'signkey',
        'days',
        'set_serial',
        'extfile',
        'extensions',
        'ext',
      ],
    });
    // Writing or signing: not a look at a certificate.
    if (has(o, 'out', 'signkey', 'CA', 'req', 'x509toreq')) return null;
    const file = val(o, 'in');
    if (!file) return null;
    const path = resolvePath(file, cwd);
    if (!path) return null;
    return s('certs.file', { section: 'certs', path }, path);
  }
  if (sub === 's_client') {
    const o = scan(rest, {
      single: [
        'connect',
        'servername',
        'CAfile',
        'CApath',
        'cert',
        'key',
        'proxy',
        'starttls',
        'verify',
        'alpn',
        'host',
        'port',
      ],
    });
    const target = val(o, 'connect');
    if (!target) return null;
    const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:\s]+)):([0-9]{1,5})$/.exec(target);
    if (!m) return null;
    const host = m[1] ?? m[2]!;
    const port = Number(m[3]);
    if (!(port > 0 && port < 65536) || !(HOST_RE.test(host) || m[1])) return null;
    return s('certs.remote', { section: 'certs', host, port }, `${host}:${port}`);
  }
  return null;
};

const K8S_KINDS: Record<string, string> = {};
for (const [kind, names] of Object.entries({
  pods: ['po', 'pod', 'pods'],
  deployments: ['deploy', 'deployment', 'deployments'],
  statefulSets: ['sts', 'statefulset', 'statefulsets'],
  daemonSets: ['ds', 'daemonset', 'daemonsets'],
  jobs: ['job', 'jobs'],
  cronJobs: ['cj', 'cronjob', 'cronjobs'],
  services: ['svc', 'service', 'services'],
  ingresses: ['ing', 'ingress', 'ingresses'],
  configMaps: ['cm', 'configmap', 'configmaps'],
  secrets: ['secret', 'secrets'],
  persistentVolumes: ['pv', 'persistentvolume', 'persistentvolumes'],
  persistentVolumeClaims: ['pvc', 'persistentvolumeclaim', 'persistentvolumeclaims'],
  namespaces: ['ns', 'namespace', 'namespaces'],
  nodes: ['no', 'node', 'nodes'],
  events: ['ev', 'event', 'events'],
})) {
  for (const n of names) K8S_KINDS[n] = kind;
}

/** `pods`, `deploy.apps`, `Pod` → the section's kind id. */
function k8sKind(word: string): string | null {
  const base = word.toLowerCase().split('.')[0]!;
  return K8S_KINDS[base] ?? null;
}

const kubectl: Matcher = (args) => {
  const o = scan(args, {
    short: 'nolLcsv',
    long: [
      'namespace',
      'context',
      'output',
      'selector',
      'field-selector',
      'sort-by',
      'label-columns',
      'chunk-size',
      'request-timeout',
      'container',
      'since',
      'since-time',
      'tail',
      'template',
      'kubeconfig',
      'server',
      'cluster',
      'user',
      'token',
      'as',
      'as-group',
      'certificate-authority',
      'v',
      'max-log-requests',
      'pod-running-timeout',
      'limit-bytes',
    ],
  });
  // A cluster or identity other than the server's kubeconfig says.
  if (
    has(
      o,
      'kubeconfig',
      's',
      'server',
      'cluster',
      'user',
      'token',
      'as',
      'as-group',
      'certificate-authority',
      'insecure-skip-tls-verify',
    )
  )
    return null;
  const ns = val(o, 'n', 'namespace');
  const all = has(o, 'A', 'all-namespaces');
  if (ns !== null && !DNS_RE.test(ns)) return null;
  const context = val(o, 'context');
  if (context !== null && !/^[A-Za-z0-9@:._/-]{1,253}$/.test(context)) return null;
  const [verb, ...ops] = o.operands;
  const base = {
    section: 'k8s' as const,
    ...(ns !== null && !all ? { namespace: ns } : {}),
    // ── s7b: kubeconfig context (navigate.ts optional field) ──
    ...(context !== null ? { context } : {}),
    // ── end s7b ──
  };
  const where = ns !== null && !all ? ns : null;
  if (verb === 'logs') {
    const target = ops[0];
    if (ops.length !== 1 || !target) return null;
    const [kindWord, name] = target.includes('/') ? target.split('/', 2) : ['pods', target];
    const kind = k8sKind(kindWord!);
    if (!kind || !name || !DNS_RE.test(name)) return null;
    return s('k8s.logs', { ...base, kind, name }, joinDetail(where, `${kindWord}/${name}`));
  }
  if (verb !== 'get' && verb !== 'describe' && verb !== 'top') return null;
  const first = ops[0];
  if (first === undefined) return null;
  let kindWord = first;
  let name: string | undefined = ops[1];
  if (first.includes('/')) {
    [kindWord, name] = first.split('/', 2) as [string, string];
    if (ops.length > 1) return null;
  } else if (ops.length > 2) name = undefined; // several names: the list
  if (kindWord.includes(',')) return s('k8s.get', base, where);
  const kind = k8sKind(kindWord);
  if (verb === 'top' && kind !== 'pods' && kind !== 'nodes') return null;
  if (!kind) return kindWord === 'all' ? s('k8s.get', base, where) : null;
  if (name !== undefined && !DNS_RE.test(name)) return null;
  return s(
    'k8s.get',
    name !== undefined ? { ...base, kind, name } : { ...base, kind },
    joinDetail(where, name !== undefined ? `${kindWord}/${name}` : kindWord),
  );
};

const joinDetail = (...parts: (string | null)[]) => parts.filter(Boolean).join(' · ') || null;

const crontab: Matcher = (args) => {
  const o = scan(args, { short: 'u' });
  // -l lists, -e edits (the section shows the result); -r/-i remove, a file installs.
  if (o.operands.length > 0 || has(o, 'r', 'i')) return null;
  return has(o, 'l', 'e') ? s('sched.cron', { section: 'scheduler', tab: 'cron' }) : null;
};

const fw = () => s('fw.rules', { section: 'firewall' });

const ufw: Matcher = (args) => (args[0] === 'status' ? fw() : null);

const iptables: Matcher = (args) => {
  const o = scan(args, { short: 't', long: ['table'] });
  return has(o, 'L', 'S', 'list', 'list-rules') &&
    !has(o, 'A', 'D', 'I', 'F', 'X', 'P', 'Z', 'N', 'R', 'E')
    ? fw()
    : null;
};

const nft: Matcher = (args) => {
  const o = scan(args, { short: 'fI', long: ['file', 'includepath'] });
  if (has(o, 'f', 'file')) return null;
  return o.operands[0] === 'list' ? fw() : null;
};

const firewallCmd: Matcher = (args) =>
  args.length > 0 &&
  args.every((a) => /^--(list-|get-|state$|zone=)/.test(a) || a === '--permanent')
    ? fw()
    : null;

const PKG_RE = /^[a-z0-9][a-z0-9+.:_-]{0,127}$/;
const pkg = (name?: string) =>
  s('pkg.list', name ? { section: 'packages', name } : { section: 'packages' }, name ?? null);

const dpkg: Matcher = (args) => {
  const o = scan(args);
  if (!has(o, 'l', 'list')) return null;
  if (o.operands.length === 0) return pkg();
  return o.operands.length === 1 && PKG_RE.test(o.operands[0]!) ? pkg(o.operands[0]) : null;
};

const apt: Matcher = (args) => {
  const o = scan(args, { short: 'oc', long: ['option', 'config-file'] });
  if (o.operands[0] !== 'list') return null;
  const names = o.operands.slice(1);
  if (names.length === 0) return pkg();
  return names.length === 1 && PKG_RE.test(names[0]!) ? pkg(names[0]) : null;
};

const rpm: Matcher = (args) => {
  const o = scan(args);
  return has(o, 'q') && has(o, 'a') && o.operands.length === 0 ? pkg() : null;
};

const dnf: Matcher = (args) => {
  const o = scan(args);
  return o.operands[0] === 'list' && o.operands.length <= 2 ? pkg() : null;
};

const apk: Matcher = (args) => (args.length === 1 && args[0] === 'info' ? pkg() : null);

const MATCHERS: Record<string, Matcher> = {
  docker,
  'docker-compose': (args) => compose(args),
  htop: top,
  top,
  btop: top,
  atop: top,
  ps,
  free,
  vmstat: free,
  df,
  lsblk: df,
  du,
  ncdu: du,
  ls,
  ss,
  netstat,
  lsof,
  ip,
  ifconfig,
  systemctl,
  journalctl,
  tail,
  git,
  openssl,
  kubectl,
  crontab,
  ufw,
  iptables,
  ip6tables: iptables,
  'iptables-save': fw,
  nft,
  'firewall-cmd': firewallCmd,
  dpkg,
  'dpkg-query': dpkg,
  apt,
  rpm,
  dnf,
  yum: dnf,
  apk,
};
