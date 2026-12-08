/**
 * A small POSIX-shell lexer for Smart Command Visualization (ТЗ §23,
 * ADR-0031). It reads one submitted command line into simple commands; it
 * never evaluates anything. Whatever it cannot read for certain (command
 * substitution, here-documents, subshells, unbalanced quotes, a trailing
 * line continuation) makes the whole line unreadable: `null`, and the
 * caller suggests nothing.
 */

/** One word of a command after quote removal. */
export interface Word {
  /** The text after quote removal (`'a b'` → `a b`, `\x` → `x`). */
  text: string;
  /** Holds an unquoted or double-quoted `$` expansion: its value is unknown. */
  dynamic: boolean;
  /** Holds an unquoted glob character (`*`, `?`, `[`). */
  glob: boolean;
  /** Starts with an unquoted `~` (tilde expansion: a home we do not know). */
  tilde: boolean;
}

/** `NAME=value` before the command word. */
export interface Assignment {
  name: string;
  value: Word;
}

export interface SimpleCommand {
  assigns: Assignment[];
  words: Word[];
}

/** How a pipeline is joined to the one before it. */
export type ListOp = '&&' | '||' | ';' | '&';

export interface Pipeline {
  /** The operator before this pipeline; null for the first one. */
  op: ListOp | null;
  commands: SimpleCommand[];
}

type Token = { type: 'word'; word: Word } | { type: 'op'; op: ListOp | '|' } | { type: 'redirect' };

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Splits `line` into pipelines of simple commands, or null when it cannot be read for sure. */
export function parseLine(line: string): Pipeline[] | null {
  const tokens = tokenize(line);
  if (!tokens) return null;
  const out: Pipeline[] = [];
  let pipeline: Pipeline = { op: null, commands: [] };
  let cmd: SimpleCommand = { assigns: [], words: [] };
  let expectTarget = false;

  const endCommand = (): boolean => {
    if (cmd.words.length === 0 && cmd.assigns.length === 0) return false;
    pipeline.commands.push(cmd);
    cmd = { assigns: [], words: [] };
    return true;
  };

  for (const tok of tokens) {
    if (tok.type === 'redirect') {
      if (expectTarget) return null;
      expectTarget = true;
      continue;
    }
    if (tok.type === 'word') {
      // A redirection's target is not a word of the command.
      if (expectTarget) {
        expectTarget = false;
        continue;
      }
      const w = tok.word;
      if (cmd.words.length === 0 && ASSIGN_RE.test(w.text) && !w.text.startsWith('=')) {
        const eq = w.text.indexOf('=');
        cmd.assigns.push({
          name: w.text.slice(0, eq),
          value: { ...w, text: w.text.slice(eq + 1) },
        });
        continue;
      }
      // `!` negates a pipeline's status; it does not change what runs.
      if (cmd.words.length === 0 && pipeline.commands.length === 0 && w.text === '!') continue;
      cmd.words.push(w);
      continue;
    }
    if (expectTarget) return null;
    if (tok.op === '|') {
      if (!endCommand()) return null;
      continue;
    }
    // A list operator ends the pipeline (`a && b`, `a; b`, `a &`).
    const had = endCommand() || pipeline.commands.length > 0;
    if (!had) {
      // `; ;` or a leading `&&` is a syntax error for the shell too.
      return null;
    }
    out.push(pipeline);
    pipeline = { op: tok.op, commands: [] };
  }
  if (expectTarget) return null;
  if (endCommand() || pipeline.commands.length > 0) out.push(pipeline);
  else if (pipeline.op === '&&' || pipeline.op === '||') return null; // `a &&` waits for more
  // A trailing `|` (the shell asks for more input): nothing ran yet.
  if (tokens.length > 0 && tokens[tokens.length - 1]!.type === 'op') {
    const last = tokens[tokens.length - 1] as { op: string };
    if (last.op === '|') return null;
  }
  return out;
}

function tokenize(line: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  let cur: Word | null = null;
  const word = (): Word => (cur ??= { text: '', dynamic: false, glob: false, tilde: false });
  const flush = () => {
    if (cur) tokens.push({ type: 'word', word: cur });
    cur = null;
  };
  const n = line.length;

  while (i < n) {
    const c = line[i]!;
    if (c === ' ' || c === '\t') {
      flush();
      i += 1;
      continue;
    }
    if (c === '\n' || c === '\r') return null; // one logical line only
    if (c === '#' && cur === null) break; // a comment to the end of the line
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word().text += line.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      const w = word();
      i += 1;
      let closed = false;
      while (i < n) {
        const d = line[i]!;
        if (d === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (d === '`') return null;
        if (d === '$') {
          if (line[i + 1] === '(') return null;
          w.dynamic = true;
        }
        if (d === '\\' && i + 1 < n && '$`"\\'.includes(line[i + 1]!)) {
          w.text += line[i + 1];
          i += 2;
          continue;
        }
        w.text += d;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= n) return null; // line continuation: more is coming
      word().text += line[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') return null;
    if (c === '$') {
      const next = line[i + 1];
      if (next === '(') return null;
      // `$'…'` (ANSI-C quoting): escapes we do not decode.
      if (next === "'" || next === '"') return null;
      word().dynamic = true;
      word().text += c;
      i += 1;
      continue;
    }
    // Subshells, groups, functions, brace expansion (`a{b,c}`, an unquoted
    // `{{.Names}}`): not read here.
    if ('(){}'.includes(c)) return null;
    if (c === '|' || c === '&' || c === ';') {
      flush();
      const two = line.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        tokens.push({ type: 'op', op: two });
        i += 2;
      } else if (two === '|&') {
        tokens.push({ type: 'op', op: '|' });
        i += 2;
      } else if (two === ';;' || two === ';&') {
        return null; // `case` syntax
      } else if (c === '&' && line[i + 1] === '>') {
        // `&>file`, `&>>file`: both streams to a file.
        i += line[i + 2] === '>' ? 3 : 2;
        tokens.push({ type: 'redirect' });
      } else {
        tokens.push({ type: 'op', op: c as '|' | '&' | ';' });
        i += 1;
      }
      continue;
    }
    if (c === '<' || c === '>') {
      // A file descriptor number right before it belongs to the redirection.
      if (cur !== null && /^[0-9]+$/.test((cur as Word).text) && !(cur as Word).dynamic) cur = null;
      flush();
      const next = line[i + 1];
      if (c === '<' && next === '<') return null; // here-document / here-string
      if (next === '(') return null; // process substitution
      i += 1;
      if (line[i] === '>' || line[i] === '|' || (c === '<' && line[i] === '>')) i += 1;
      if (line[i] === '&') {
        // `>&2`, `<&0`, `>&-`: duplicates a descriptor, no file word follows.
        i += 1;
        let fd = '';
        while (i < n && /[0-9-]/.test(line[i]!)) fd += line[i++];
        if (!fd) return null;
        tokens.push({ type: 'redirect' });
        tokens.push({
          type: 'word',
          word: { text: fd, dynamic: false, glob: false, tilde: false },
        });
        continue;
      }
      tokens.push({ type: 'redirect' });
      continue;
    }
    const w = word();
    if (c === '~' && w.text === '') w.tilde = true;
    if (c === '*' || c === '?' || c === '[') w.glob = true;
    w.text += c;
    i += 1;
  }
  flush();
  return tokens;
}
