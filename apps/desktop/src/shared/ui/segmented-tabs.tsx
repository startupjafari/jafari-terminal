import { useEffect, useRef, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useScrollRow } from '../lib/use-scroll-row';
import { cn } from '../lib/utils';
import { useScopedControlSize } from './control-size-context';

// Переключатель разделов страницы для шапки (PageHeader). Раньше каждый экран
// собирал такие табы вручную: контейнер `bg-muted/50` + активная вкладка сплошным
// `bg-primary` — тяжёлый синий блок внутри шапки. Здесь единый компонент в том же
// визуальном языке, что пункты сайдбара: подсветка активного `bg-primary/10 text-primary`,
// неактивные — приглушённые, без обводки-контейнера.
//
// Ряд, который не влез, становится дорожкой с прокруткой: тянется мышью и крутится колесом
// (`useScrollRow`), у краёв затухание «есть ещё», активный таб сам подъезжает в видимую
// зону после смены значения.

export interface SegmentedTabItem<T extends string> {
  value: T;
  label: ReactNode;
  /** Счётчик справа от подписи (например число новых жалоб). 0 не показывается. */
  count?: number;
  /**
   * Тон счётчика. Без него — прежний нейтральный (в активной вкладке — оттенок акцента).
   * `accent` — сплошной акцент: «здесь ждут ответа» (папки чатов, как в Telegram);
   * `muted` — сплошной серый: непрочитанное есть, но всё оно в заглушённых чатах.
   */
  countTone?: 'accent' | 'muted';
  icon?: LucideIcon;
}

export interface SegmentedTabsProps<T extends string> {
  items: readonly SegmentedTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Доступное имя группы переключателей. */
  'aria-label'?: string;
  /**
   * Не действует. В StudentHub ряд сворачивался в селектор на экране уже 400 px; окно
   * Jafari Terminal не уже 900 px, и сворачивание убрано. Проп оставлен для совместимости вызовов.
   * @deprecated
   */
  collapsible?: boolean;
  /**
   * Не действует (v4, ADR-0037): переключатель всегда высотой контролов своей полосы —
   * `--h-control` (32 px) в тулбаре и шапке, `--h-control-row` (24 px) внутри
   * `ControlSizeProvider size="sm"` (строка, вкладка). Проп оставлен для совместимости.
   * @deprecated
   */
  compact?: boolean;
  /**
   * Правый клик (и клавиша «контекстное меню») по вкладке. Ряд сам меню не рисует — он
   * только сообщает, по какой вкладке нажали: содержимое меню зависит от того, что за ряд,
   * а разбирать это внутри общего компонента значило бы тянуть в него чужие домены.
   */
  onItemContextMenu?: (value: T, event: React.MouseEvent<HTMLElement>) => void;
  /**
   * Вкладки делят ширину ряда поровну — переключатель внутри окна (друзья и заявки), где
   * ряд стоит во всю ширину: пункты одной ширины, и активная подложка не прыгает по длине
   * подписи при переключении.
   */
  stretch?: boolean;
  className?: string;
}

export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  'aria-label': ariaLabel,
  onItemContextMenu,
  stretch = false,
  className,
}: SegmentedTabsProps<T>) {
  const row = useScrollRow<HTMLDivElement>();
  const { reveal } = row;
  // Inside a row (ControlSizeProvider sm) — the row's control height; else the bar's.
  const small = useScopedControlSize() === 'sm';
  const activeRef = useRef<HTMLButtonElement | null>(null);

  // Активный раздел не остаётся за обрезом: после смены значения дорожка подвозит его
  // в видимую зону.
  useEffect(() => {
    reveal(activeRef.current);
  }, [value, reveal]);

  function countPill(isActive: boolean, tone?: SegmentedTabItem<T>['countTone']): string {
    return cn(
      'shrink-0 rounded-sm px-2 text-center text-caption font-semibold tabular-nums',
      tone === 'accent'
        ? 'bg-primary text-primary-foreground'
        : tone === 'muted'
          ? 'bg-muted-foreground text-background'
          : isActive
            ? 'bg-primary/15 text-primary'
            : 'bg-foreground/10 text-muted-foreground',
    );
  }

  return (
    <div
      ref={row.ref}
      role="group"
      aria-label={ariaLabel}
      // Список может не влезть в узкое окно — прокрутка без видимой полосы, зато с
      // затуханием у краёв и перетаскиванием (см. useScrollRow).
      className={cn(
        // v4 (ADR-0037): весь переключатель — ОДИН контрол полосы: снаружи ровно
        // `--h-control` (32 px; в строке — `--h-control-row`), скругление контрола `--r-md`,
        // как у кнопки и поля рядом. Дорожка 2 px, рамка — внутреннее кольцо (места не
        // занимает); сегменты — во всю высоту дорожки, скругление 6 − 2 = 4 px.
        'flex max-w-full min-w-0 items-stretch gap-0.5 overflow-x-auto rounded-lg bg-muted/50',
        small ? 'h-(--h-control-row)' : 'h-(--h-control)',
        'p-0.5 ring-1 ring-border ring-inset',
        stretch && 'w-full',
        '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        row.overflowing && 'cursor-grab',
        row.dragging && 'cursor-grabbing select-none',
        className,
      )}
      style={{ maskImage: row.fadeMask, WebkitMaskImage: row.fadeMask }}
    >
      {items.map((item) => {
        const isActive = item.value === value;
        const Icon = item.icon;
        return (
          <button
            key={item.value}
            ref={isActive ? activeRef : undefined}
            type="button"
            // aria-pressed, а не role="tab": это фильтр-переключатель, а связанной
            // tabpanel-области с id здесь нет — неполная tab-семантика хуже честной кнопки.
            aria-pressed={isActive}
            onClick={() => onChange(item.value)}
            onContextMenu={onItemContextMenu ? (e) => onItemContextMenu(item.value, e) : undefined}
            className={cn(
              // Высота — дорожка (h-full): весь ряд равен контролам полосы.
              'flex h-full shrink-0 cursor-pointer items-center gap-2 rounded-sm whitespace-nowrap transition-colors outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
              small ? 'gap-1 px-2 text-caption font-medium' : 'px-3 text-label',
              stretch && 'flex-1 justify-center',
              isActive
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {Icon && <Icon className="size-4 shrink-0" aria-hidden />}
            {item.label}
            {!!item.count && (
              <span className={countPill(isActive, item.countTone)}>
                {item.count > 99 ? '99+' : item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
