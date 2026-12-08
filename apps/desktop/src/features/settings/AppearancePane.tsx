import { useRef, type KeyboardEvent } from 'react';
import { Check, Server, SquareTerminal } from 'lucide-react';
import type { Settings, Theme, UiDensity, WindowChrome } from '@jafari-terminal/shared-types';

import { SYSTEM_ACCENT_LABEL, systemAccentHint } from '../../app/accent';
import { UI_SCALES } from '../../app/appearance';
import { OS } from '../../app/platform';
import { Button } from '../../components/Button';
import { TextInput } from '../../components/Field';
import {
  restartNeeded,
  useChromeInfo,
  WINDOW_CHROME_RESTART,
  windowChromeHint,
} from '../../layouts/windowChrome';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { ToggleSwitch } from '../../shared/ui/toggle-switch';
import type { SettingsPatch } from '../../stores/settings';
import { Toggle } from './controls';
import { GroupBlock, Row, Section, Segments } from './SettingsView';

const DENSITIES: { value: UiDensity; label: string }[] = [
  { value: 'compact', label: 'Компактная' },
  { value: 'comfortable', label: 'Обычная' },
];

const CHROMES: { value: WindowChrome; label: string }[] = [
  { value: 'integrated', label: 'Встроенный' },
  { value: 'native', label: 'Системный' },
];

/**
 * Внешний вид: the theme as thumbnails, the accent, the interface's scale
 * and density, the window's title bar, and a preview of real controls in
 * what is chosen now (the window itself already shows it).
 */
export function AppearancePane({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (patch: SettingsPatch) => unknown;
}) {
  return (
    <>
      <Section title="Тема и цвет" subtitle="Оформление всех окон Jafari Terminal">
        <GroupBlock id="theme" className="flex flex-col gap-3 py-4">
          <div>
            <p className="text-sm font-medium">Тема</p>
            <p className="text-[13px] text-muted-foreground">
              «Как в системе» следует за светлым и тёмным режимом ОС
            </p>
          </div>
          <ThemePicker value={settings.theme} onChange={(theme) => onChange({ theme })} />
        </GroupBlock>
        <Toggle
          id="accent"
          label={SYSTEM_ACCENT_LABEL}
          hint={systemAccentHint(OS)}
          checked={settings.useSystemAccent}
          onChange={(useSystemAccent) => onChange({ useSystemAccent })}
        />
      </Section>

      <Section title="Масштаб и плотность" subtitle="Размер текста и элементов интерфейса">
        <Row
          id="uiScale"
          label="Масштаб интерфейса"
          hint="Всё окно целиком, вместе с терминалом; применяется сразу во всех окнах"
        >
          <Segments
            label="Масштаб интерфейса"
            options={UI_SCALES.map((s) => ({ value: String(s), label: `${s}%` }))}
            value={String(settings.uiScale ?? 100)}
            onChange={(v) => onChange({ uiScale: Number(v) })}
          />
        </Row>
        <Row
          id="uiDensity"
          label="Плотность интерфейса"
          hint="Обычная — кнопки и строки крупнее, удобнее на сенсорном экране"
        >
          <Segments
            label="Плотность интерфейса"
            options={DENSITIES}
            value={settings.uiDensity}
            onChange={(uiDensity) => onChange({ uiDensity })}
          />
        </Row>
      </Section>

      <Section title="Окно" subtitle="Строка заголовка главного окна и настроек">
        <WindowChromeRow
          value={settings.windowChrome}
          onChange={(windowChrome) => onChange({ windowChrome })}
        />
      </Section>

      <Section title="Предпросмотр" subtitle="Элементы интерфейса с выбранным оформлением">
        <GroupBlock id="appearancePreview" className="py-4">
          <AppearancePreview />
        </GroupBlock>
      </Section>
    </>
  );
}

/**
 * «Заголовок окна» (ADR-0019). Windows and Linux switch the open windows at
 * once; on macOS the windows keep their title bar until the next start, and
 * the hint says so while the choice differs from what they have.
 */
function WindowChromeRow({
  value,
  onChange,
}: {
  value: WindowChrome;
  onChange: (v: WindowChrome) => void;
}) {
  const info = useChromeInfo();
  return (
    <Row
      id="windowChrome"
      label="Заголовок окна"
      hint={restartNeeded(info, value) ? WINDOW_CHROME_RESTART : windowChromeHint(OS)}
    >
      <Segments label="Заголовок окна" options={CHROMES} value={value} onChange={onChange} />
    </Row>
  );
}

// ---- theme thumbnails ---------------------------------------------------------

/**
 * The few colours a thumbnail needs, as styles/index.css defines them for
 * `:root` (light) and `.dark` — a thumbnail shows a theme the window is not in.
 */
const SWATCH = {
  light: {
    bg: 'oklch(1 0 0)',
    sidebar: 'oklch(0.985 0 0)',
    border: 'oklch(0.928 0.006 264.5)',
    muted: 'oklch(0.967 0.003 264.5)',
    text: 'oklch(0.545 0.023 264.4)',
    primary: 'oklch(0.546 0.215 262.9)',
  },
  dark: {
    bg: 'oklch(0.177 0.009 264.3)',
    sidebar: 'oklch(0.214 0.019 266.1)',
    border: 'oklch(0.311 0.022 259.4)',
    muted: 'oklch(0.261 0.024 267.1)',
    text: 'oklch(0.714 0.019 261.3)',
    primary: 'oklch(0.573 0.188 259.8)',
  },
} as const;

const THEMES: { value: Theme; label: string }[] = [
  { value: 'dark', label: 'Тёмная' },
  { value: 'light', label: 'Светлая' },
  { value: 'system', label: 'Как в системе' },
];

function ThemePicker({ value, onChange }: { value: Theme; onChange: (t: Theme) => void }) {
  const group = useRef<HTMLDivElement>(null);
  // A radio group: arrows move the choice (and the focus) along the cards.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = THEMES.findIndex((t) => t.value === value);
    const next = THEMES[(i + step + THEMES.length) % THEMES.length]!.value;
    onChange(next);
    group.current?.querySelector<HTMLElement>(`[data-theme-card="${next}"]`)?.focus();
  };
  return (
    <div
      ref={group}
      role="radiogroup"
      aria-label="Тема"
      onKeyDown={onKeyDown}
      className="grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] gap-3"
    >
      {THEMES.map((t) => {
        const on = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-theme-card={t.value}
            onClick={() => onChange(t.value)}
            className={cn(
              'group flex flex-col gap-2 rounded-xl p-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
              on ? 'bg-primary/10 ring-2 ring-primary' : 'ring-1 ring-border hover:bg-muted/60',
            )}
          >
            <ThemeThumb theme={t.value} />
            <span className="flex items-center gap-1.5 px-1 text-sm font-medium">
              <span
                aria-hidden
                className={cn(
                  'grid size-4 shrink-0 place-items-center rounded-full border',
                  on ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
                )}
              >
                {on && <Check className="size-3" strokeWidth={3} />}
              </span>
              {t.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** A tiny window in the theme's colours; «system» is light and dark split on the diagonal. */
function ThemeThumb({ theme }: { theme: Theme }) {
  if (theme === 'system')
    return (
      <span className="relative block aspect-[16/10] overflow-hidden rounded-lg">
        <MiniWindow palette={SWATCH.light} className="absolute inset-0" />
        <MiniWindow
          palette={SWATCH.dark}
          className="absolute inset-0 [clip-path:polygon(100%_0,100%_100%,0_100%)]"
        />
      </span>
    );
  return <MiniWindow palette={SWATCH[theme]} className="aspect-[16/10] rounded-lg" />;
}

function MiniWindow({
  palette: c,
  className,
}: {
  palette: (typeof SWATCH)['light' | 'dark'];
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn('flex overflow-hidden border', className)}
      style={{ background: c.bg, borderColor: c.border }}
    >
      <span
        className="flex w-[28%] flex-col gap-1 border-r p-1.5"
        style={{ background: c.sidebar, borderColor: c.border }}
      >
        <span className="h-1.5 w-3/4 rounded-full" style={{ background: c.primary }} />
        <span className="h-1 w-full rounded-full" style={{ background: c.muted }} />
        <span className="h-1 w-2/3 rounded-full" style={{ background: c.muted }} />
        <span className="h-1 w-5/6 rounded-full" style={{ background: c.muted }} />
      </span>
      <span className="flex flex-1 flex-col">
        <span
          className="h-[18%] border-b"
          style={{ background: c.sidebar, borderColor: c.border }}
        />
        <span className="flex flex-1 flex-col gap-1 p-1.5">
          <span className="h-1 w-1/2 rounded-full" style={{ background: c.text, opacity: 0.6 }} />
          <span className="h-1 w-5/6 rounded-full" style={{ background: c.muted }} />
          <span className="h-1 w-2/3 rounded-full" style={{ background: c.muted }} />
          <span
            className="mt-auto h-2 w-1/3 self-end rounded-sm"
            style={{ background: c.primary }}
          />
        </span>
      </span>
    </span>
  );
}

// ---- preview ----------------------------------------------------------------------

/**
 * Real controls of the app, live: the theme, the accent, the density and
 * the scale apply to them as to the rest of the window. Nothing here changes
 * a setting.
 */
function AppearancePreview() {
  return (
    <div
      aria-label="Предпросмотр оформления"
      role="group"
      className="pointer-events-none overflow-hidden rounded-xl border border-border bg-background select-none"
      // Decorative: no control in it can be reached or changed.
      inert
    >
      <div className="flex h-(--h-lg) items-center gap-2 border-b border-border bg-sidebar px-3">
        <span className="flex h-7 items-center gap-1.5 rounded-md bg-background px-2 text-[13px] font-medium ring-1 ring-border">
          <Server className="size-4 text-muted-foreground" />
          web1
          <span className="size-1.5 rounded-full bg-success" />
        </span>
        <span className="flex h-7 items-center gap-1.5 px-2 text-[13px] text-muted-foreground">
          <SquareTerminal className="size-4" />
          Локальный
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3 p-4">
        <Button variant="primary">Подключить</Button>
        <Button>Отмена</Button>
        <TextInput aria-label="Пример поля" className="w-48" defaultValue="deploy@web1" readOnly />
        <ToggleSwitch label="Пример переключателя" checked onChange={() => {}} />
        <Badge variant="success">онлайн</Badge>
        <Badge variant="warning">внимание</Badge>
      </div>
      <div className="flex flex-col border-t border-border">
        {['prod-api', 'staging-db'].map((name, i) => (
          <div
            key={name}
            className={cn(
              'flex h-(--table-row-height) items-center gap-2 px-4 text-sm',
              i === 0 && 'bg-primary/10 text-primary',
            )}
          >
            <Server className="size-4" />
            {name}
            <span className="ml-auto text-xs text-muted-foreground tabular-nums">CPU 23%</span>
          </div>
        ))}
      </div>
    </div>
  );
}
