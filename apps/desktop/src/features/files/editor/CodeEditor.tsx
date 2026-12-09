/**
 * CodeMirror 6 in a React component. This module (and CodeMirror with it)
 * is loaded only when the editor opens (`React.lazy` in TextEditor.tsx), so
 * the terminal's start-up bundle does not carry it.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
  type LanguageSupport,
} from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

import type { EditorLanguage } from './languages';

/**
 * A token colour lifted towards the text colour: in the dark theme it gets
 * lighter, in the light one darker — either way further from the background,
 * so the hues of the palette read at 4.5:1 and more on both canvases.
 */
const ink = (token: string, share = 70) =>
  `color-mix(in oklab, var(${token}) ${share}%, var(--foreground))`;

/** Colours from the app's tokens: the editor follows the theme by itself. */
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: ink('--primary') },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: ink('--success') },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: ink('--warning') },
  {
    tag: [t.comment, t.meta, t.lineComment, t.blockComment],
    color: 'var(--subtle-foreground)',
    fontStyle: 'italic',
  },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], color: ink('--chart-4') },
  { tag: [t.tagName, t.typeName, t.className, t.namespace], color: ink('--chart-2') },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName],
    color: ink('--chart-1', 60),
  },
  { tag: [t.variableName, t.labelName], color: 'var(--foreground)' },
  {
    tag: [t.constant(t.variableName), t.standard(t.variableName), t.escape],
    color: ink('--warning', 60),
  },
  { tag: [t.operator, t.punctuation, t.bracket], color: 'var(--muted-foreground)' },
  { tag: [t.link, t.url], color: ink('--primary'), textDecoration: 'underline' },
  { tag: t.heading, fontWeight: '600', color: ink('--primary') },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '600' },
  { tag: t.invalid, color: 'var(--destructive)' },
]);

const theme = EditorView.theme({
  '&': {
    height: '100%',
    // The app's body size (13 px on macOS, 14 px elsewhere): follows density and zoom.
    fontSize: 'var(--text-sm)',
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
  },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.55' },
  '.cm-content': { padding: 'var(--s-1) 0' },
  '.cm-gutters': {
    backgroundColor: 'var(--card)',
    color: 'var(--subtle-foreground)',
    borderRight: '1px solid var(--border)',
  },
  '.cm-activeLineGutter': { backgroundColor: 'var(--accent)', color: 'var(--foreground)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--accent) 60%, transparent)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 30%, transparent) !important',
  },
  '.cm-panels': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
  '.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in oklab, var(--warning) 35%, transparent)' },
  '.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in oklab, var(--warning) 60%, transparent)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 22%, transparent)',
    outline: '1px solid color-mix(in oklab, var(--primary) 50%, transparent)',
  },
});

async function loadLanguage(lang: EditorLanguage): Promise<Extension> {
  const legacy = async (
    load: () => Promise<Parameters<typeof StreamLanguage.define>[0]>,
  ): Promise<Extension> => StreamLanguage.define(await load());
  let support: LanguageSupport | Extension;
  switch (lang) {
    case 'json':
      support = (await import('@codemirror/lang-json')).json();
      break;
    case 'yaml':
      support = (await import('@codemirror/lang-yaml')).yaml();
      break;
    case 'xml':
      support = (await import('@codemirror/lang-xml')).xml();
      break;
    case 'sql':
      support = (await import('@codemirror/lang-sql')).sql();
      break;
    case 'shell':
      support = await legacy(
        async () => (await import('@codemirror/legacy-modes/mode/shell')).shell,
      );
      break;
    case 'nginx':
      support = await legacy(
        async () => (await import('@codemirror/legacy-modes/mode/nginx')).nginx,
      );
      break;
    case 'toml':
      support = await legacy(async () => (await import('@codemirror/legacy-modes/mode/toml')).toml);
      break;
    case 'properties':
      support = await legacy(
        async () => (await import('@codemirror/legacy-modes/mode/properties')).properties,
      );
      break;
    case 'dockerfile':
      support = await legacy(
        async () => (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile,
      );
      break;
    default:
      support = [];
  }
  return support;
}

export interface CodeEditorHandle {
  getText: () => string;
  focus: () => void;
}

export default function CodeEditor({
  initial,
  language,
  lineSeparator,
  readOnly,
  wrap = false,
  label,
  onChange,
  onSave,
  onCursor,
  handleRef,
  // ── s7a: links ──
  jumpTo,
  // ── end s7a ──
}: {
  initial: string;
  language: EditorLanguage;
  lineSeparator: '\n' | '\r\n';
  readOnly?: boolean;
  /** Soft-wrap long lines (changes without losing the text or history). */
  wrap?: boolean;
  label: string;
  /** Called on each edit (cheap: the text is read only when saving). */
  onChange: () => void;
  /** Ctrl+S / ⌘S inside the editor. */
  onSave: () => void;
  /** The cursor moved: its line and column, 1-based (the status bar). */
  onCursor?: (line: number, col: number) => void;
  handleRef: React.RefObject<CodeEditorHandle | null>;
  // ── s7a: links ──
  /** Put the cursor on this line (1-based) and scroll to it; `n` repeats it. */
  jumpTo?: { line: number; n: number } | null;
  // ── end s7a ──
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const wrapSlot = useRef(new Compartment());
  const latest = useRef({ onChange, onSave, onCursor });
  useLayoutEffect(() => {
    latest.current = { onChange, onSave, onCursor };
  });

  useEffect(() => {
    if (!host.current) return;
    const langSlot = new Compartment();
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          lineNumbers(),
          foldGutter(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          syntaxHighlighting(highlight),
          theme,
          langSlot.of([]),
          wrapSlot.current.of(wrap ? EditorView.lineWrapping : []),
          EditorState.lineSeparator.of(lineSeparator),
          EditorState.readOnly.of(!!readOnly),
          EditorView.contentAttributes.of({ 'aria-label': label }),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                latest.current.onSave();
                return true;
              },
            },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
            ...foldKeymap,
            ...searchKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) latest.current.onChange();
            if (u.docChanged || u.selectionSet) {
              const head = u.state.selection.main.head;
              const line = u.state.doc.lineAt(head);
              latest.current.onCursor?.(line.number, head - line.from + 1);
            }
          }),
        ],
      }),
    });
    view.current = editor;
    handleRef.current = {
      getText: () => editor.state.doc.toString(),
      focus: () => editor.focus(),
    };
    editor.focus();
    let alive = true;
    void loadLanguage(language).then((ext) => {
      if (alive) editor.dispatch({ effects: langSlot.reconfigure(ext) });
    });
    return () => {
      alive = false;
      handleRef.current = null;
      view.current = null;
      editor.destroy();
    };
    // The document is set once; a new file mounts a new editor (key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: wrapSlot.current.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  // ── s7a: links ── (after the editor above exists: effects run in order)
  const jumpLine = jumpTo?.line;
  useEffect(() => {
    const editor = view.current;
    if (!editor || jumpLine === undefined) return;
    const doc = editor.state.doc;
    const line = doc.line(Math.min(Math.max(1, Math.floor(jumpLine)), doc.lines));
    editor.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    editor.focus();
  }, [jumpLine, jumpTo?.n]);
  // ── end s7a ──

  return <div ref={host} className="h-full min-h-0 flex-1 overflow-hidden" />;
}
