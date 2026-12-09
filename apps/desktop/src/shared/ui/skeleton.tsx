import * as React from 'react';

import { cn } from '../lib/utils';

/**
 * Заглушка на время загрузки — один «брусок». Структурные заглушки (таблица, сведения,
 * KPI, график, форма, текст, список) — в `skeletons.tsx`; этот брусок — их кирпич.
 *
 * Пульсация гаснет при `prefers-reduced-motion` (`motion-reduce:animate-none`): заглушка
 * остаётся видимой плашкой `bg-muted`, без мерцания.
 *
 * `fill` — блок или строка списка, которые занимают всю доступную высоту своей оболочки
 * (DESIGN_SYSTEM §10.4): заглушке добавляется `flex-1`, а метка `data-skeleton-fill`
 * растягивает до низа области контента всю цепочку родителей (`.sh-page-fill` в
 * index.css) — пока идёт загрузка. Высоту, ниже которой нельзя, задают `min-h-*`, а не
 * `h-*`: в обычном потоке (модалка, поповер) заглушка остаётся этой высоты. Строки списка
 * с `fill` делят высоту поровну. Без `fill` — инлайн-заглушка: строка текста, аватар.
 */
function Skeleton({
  className,
  fill = false,
  ...props
}: React.ComponentProps<'div'> & { fill?: boolean }) {
  return (
    <div
      aria-hidden
      data-slot="skeleton"
      data-skeleton-fill={fill ? '' : undefined}
      className={cn(
        'animate-pulse rounded-md bg-muted motion-reduce:animate-none',
        fill && 'w-full flex-1',
        className,
      )}
      {...props}
    />
  );
}

/**
 * Брусок высотой в строку текста заданной роли: обёртка `h-lh` с кеглем роли держит
 * ровно ту высоту, что займёт строка текста после загрузки, брусок внутри — 12 px по
 * центру. Так заглушка подписи/значения не меняет высоту строки при подмене.
 */
function SkeletonText({
  role = 'body',
  className,
  barClassName,
}: {
  /** Типографская роль строки, которую заменяет брусок. */
  role?: 'body' | 'caption' | 'heading' | 'title' | 'label' | 'display' | 'mono';
  /** Ширина/выравнивание обёртки (`w-1/2`, `justify-end`). */
  className?: string;
  barClassName?: string;
}) {
  return (
    <div
      aria-hidden
      data-slot="skeleton-text"
      className={cn('flex h-lh min-w-0 items-center', ROLE[role], className)}
    >
      <Skeleton className={cn('h-3 w-full', barClassName)} />
    </div>
  );
}

const ROLE = {
  body: 'text-body',
  caption: 'text-caption',
  heading: 'text-heading',
  title: 'text-title',
  label: 'text-label',
  display: 'text-display',
  mono: 'text-mono',
} as const;

export { Skeleton, SkeletonText };
