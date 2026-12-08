import { useEffect, useState } from 'react';
import type {
  ShellSpec,
  SmartVizSettings,
  TerminalRenderer,
  TerminalSettings,
} from '@jafari-terminal/shared-types';

import { Choice } from '../../components/Choice';
import { TextInput } from '../../components/Field';
import { api } from '../../ipc/api';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { SmartVizSettingsSection } from '../smartviz/SmartVizSettings';
import { DEFAULT_FONT_STACK, TERMINAL_THEMES } from '../terminal/theme';
import { CONTROL_WIDTH, NumberInput, Toggle } from './controls';
import { BlockTitle, GroupBlock, Row, Section } from './SettingsView';
import { useResolvedTheme } from './useResolvedTheme';
import './settings.css';

export const SCROLLBACK_MIN = 100;
export const SCROLLBACK_MAX = 100_000;

/**
 * Терминал: the shell, font and cursor (with a live preview in the
 * terminal's own palette), scrolling and drawing, the clipboard — and, as a
 * group of its own, the command visualization.
 */
export function TerminalPane({
  value,
  smartViz,
  onChange,
  onSmartViz,
}: {
  value: TerminalSettings;
  smartViz: SmartVizSettings | undefined;
  onChange: (patch: Partial<TerminalSettings>) => void;
  onSmartViz: (patch: Partial<SmartVizSettings>) => void;
}) {
  const [shells, setShells] = useState<ShellSpec[]>([]);
  const [fontFamily, setFontFamily] = useState(value.fontFamily);
  // Saved from elsewhere (the other window, a reload, a reset): the field shows it.
  const [savedFont, setSavedFont] = useState(value.fontFamily);
  if (savedFont !== value.fontFamily) {
    setSavedFont(value.fontFamily);
    setFontFamily(value.fontFamily);
  }
  const commitFont = () => fontFamily !== value.fontFamily && onChange({ fontFamily });
  // Whether «Авто» means WebGL here: the core knows if GL is software (the
  // WebView masks the GPU). Asked here rather than from the terminal
  // registry, so the Settings window does not load the terminal.
  const [softwareGl, setSoftwareGl] = useState<boolean | null>(null);
  useEffect(() => {
    api.shellsList().then(setShells, () => setShells([]));
    api.appInfo().then(
      (info) => setSoftwareGl(info.softwareGl),
      () => setSoftwareGl(null),
    );
  }, []);
  const glNow =
    softwareGl === null ? '' : softwareGl ? ' (сейчас: программный GL — DOM)' : ' (сейчас: WebGL)';
  // A saved shell that is gone (uninstalled, another machine): shown as such,
  // so the field is not blank and the user can pick another.
  const missingShell =
    value.defaultShell !== '' &&
    shells.length > 0 &&
    !shells.some((s) => s.id === value.defaultShell);

  return (
    <>
      <Section title="Оболочка" subtitle="С чего начинается новый локальный терминал">
        <Row
          id="defaultShell"
          label="Оболочка по умолчанию"
          hint={
            missingShell ? (
              <span className="text-destructive">
                «{value.defaultShell}» не найдена — новые терминалы не откроются, выберите другую
              </span>
            ) : (
              'Для новых локальных терминалов'
            )
          }
        >
          <Choice
            label="Оболочка по умолчанию"
            // Fixed: a long program path is cut, not the row widened.
            className={CONTROL_WIDTH}
            value={value.defaultShell}
            onChange={(defaultShell) => onChange({ defaultShell })}
            options={[
              { value: '', label: `Системная (${shells[0]?.name ?? '—'})` },
              ...shells.map((s) => ({ value: s.id, label: `${s.name} — ${s.program}` })),
              ...(missingShell
                ? [{ value: value.defaultShell, label: `${value.defaultShell} (не найдена)` }]
                : []),
            ]}
          />
        </Row>
      </Section>

      <Section title="Шрифт и курсор" subtitle="Как выглядит текст терминала">
        <Row
          id="fontFamily"
          label="Шрифт"
          hint="CSS font-family; пусто — встроенный моноширинный набор"
        >
          <TextInput
            aria-label="Шрифт"
            className={CONTROL_WIDTH}
            value={fontFamily}
            placeholder="JetBrains Mono, monospace"
            onChange={(e) => setFontFamily(e.target.value)}
            onBlur={commitFont}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitFont();
            }}
          />
        </Row>
        <Row id="fontSize" label="Размер шрифта" hint="8–32 px">
          <NumberInput
            label="Размер шрифта"
            value={value.fontSize}
            min={8}
            max={32}
            onCommit={(fontSize) => onChange({ fontSize })}
          />
        </Row>
        <Toggle
          id="cursorBlink"
          label="Мигающий курсор"
          checked={value.cursorBlink}
          onChange={(cursorBlink) => onChange({ cursorBlink })}
        />
        <GroupBlock id="terminalPreview" className="flex flex-col gap-3 py-4">
          <BlockTitle
            label={t('settings.preview.terminal')}
            hint={t('settings.preview.terminalNote')}
          />
          <TerminalPreview
            // The field as typed: the preview follows before it is saved.
            fontFamily={fontFamily}
            fontSize={value.fontSize}
            cursorBlink={value.cursorBlink}
          />
        </GroupBlock>
      </Section>

      <Section title="Прокрутка и отрисовка" subtitle="История вывода и способ рисования">
        <Row
          id="scrollback"
          label="Строк прокрутки"
          hint={`${SCROLLBACK_MIN}–${SCROLLBACK_MAX}; память растёт с каждой вкладкой`}
        >
          <NumberInput
            label="Строк прокрутки"
            value={value.scrollback}
            min={SCROLLBACK_MIN}
            max={SCROLLBACK_MAX}
            step={1000}
            onCommit={(scrollback) => onChange({ scrollback })}
          />
        </Row>
        <Row id="renderer" label="Отрисовка" hint={`Авто: WebGL, если есть видеоускорение${glNow}`}>
          <Choice<TerminalRenderer>
            label="Отрисовка"
            className={CONTROL_WIDTH}
            value={value.renderer}
            onChange={(renderer) => onChange({ renderer })}
            options={[
              { value: 'auto', label: 'Авто' },
              { value: 'webgl', label: 'WebGL' },
              { value: 'dom', label: 'DOM' },
            ]}
          />
        </Row>
      </Section>

      <Section title="Буфер обмена и вставка" subtitle="Копирование и вставка в терминале">
        <Toggle
          id="copyOnSelect"
          label="Копировать при выделении"
          checked={value.copyOnSelect}
          onChange={(copyOnSelect) => onChange({ copyOnSelect })}
        />
        <Toggle
          id="confirmMultilinePaste"
          label="Подтверждать многострочную вставку"
          hint="Перевод строки во вставке выполняет команду сразу"
          checked={value.confirmMultilinePaste}
          onChange={(confirmMultilinePaste) => onChange({ confirmMultilinePaste })}
        />
      </Section>

      <SmartVizSettingsSection value={smartViz} onChange={onSmartViz} />
    </>
  );
}

/**
 * A few lines as the terminal would draw them: the font, its size, the
 * cursor (blinking or not) and the terminal's own palette for the current
 * theme (`TERMINAL_THEMES`). Decorative: the settings above are the source.
 */
export function TerminalPreview({
  fontFamily,
  fontSize,
  cursorBlink,
}: {
  fontFamily: string;
  fontSize: number;
  cursorBlink: boolean;
}) {
  const p = TERMINAL_THEMES[useResolvedTheme()];
  const font = fontFamily.trim() || DEFAULT_FONT_STACK;
  const ansi = [p.black, p.red, p.green, p.yellow, p.blue, p.magenta, p.cyan, p.white];
  const bright = [
    p.brightBlack,
    p.brightRed,
    p.brightGreen,
    p.brightYellow,
    p.brightBlue,
    p.brightMagenta,
    p.brightCyan,
    p.brightWhite,
  ];
  return (
    <div
      aria-label="Предпросмотр терминала"
      role="img"
      className="overflow-hidden rounded-lg border border-border"
      style={{ background: p.background, color: p.foreground }}
    >
      <div
        className="overflow-x-hidden px-4 py-3 whitespace-pre"
        style={{ fontFamily: font, fontSize, lineHeight: 1.35 }}
      >
        <div>
          <span style={{ color: p.green }}>deploy@web1</span>:
          <span style={{ color: p.blue }}>~/app</span>$ ls -la
        </div>
        <div>
          <span style={{ color: p.blue }}>drwxr-xr-x</span> config{'  '}
          <span style={{ color: p.green }}>deploy.sh</span>
          {'  '}
          <span style={{ color: p.yellow }}>README.md</span>
        </div>
        <div>
          <span style={{ color: p.red }}>error</span>: 0 ·{' '}
          <span style={{ color: p.magenta }}>warn</span>: 2 ·{' '}
          <span style={{ color: p.cyan }}>info</span>: 14
        </div>
        <div>
          <span style={{ color: p.green }}>deploy@web1</span>:
          <span style={{ color: p.blue }}>~/app</span>${' '}
          <span
            aria-hidden
            className={cn('inline-block align-text-bottom', cursorBlink && 'term-cursor-blink')}
            style={{ width: '0.6em', height: '1.15em', background: p.cursor }}
          />
        </div>
      </div>
      {/* The palette: 8 colours and their bright pairs. */}
      <div
        className="flex border-t"
        style={{ borderColor: 'color-mix(in srgb, currentColor 15%, transparent)' }}
      >
        {ansi.map((c, i) => (
          <div key={i} className="flex h-4 flex-1 flex-col">
            <span className="flex-1" style={{ background: c }} />
            <span className="flex-1" style={{ background: bright[i] }} />
          </div>
        ))}
      </div>
    </div>
  );
}
