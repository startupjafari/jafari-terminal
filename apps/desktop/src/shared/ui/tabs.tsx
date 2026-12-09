import * as React from 'react';
import { Tabs as TabsPrimitive } from 'radix-ui';

import { useScrollRow } from '../lib/use-scroll-row';
import { cn } from '../lib/utils';
import { useScopedControlSize } from './control-size-context';

// Единый Tabs (radix-ui) в визуальном языке StudentHub — том же, что у SegmentedTabs:
// видимая дорожка `bg-muted/50` и «приподнятая» активная вкладка `bg-background`.
// Вариант без дорожки (одна подсветка `bg-primary/10`) пробовали и откатили: на
// поверхности шапки `bg-sidebar` такие табы почти не читались.
// Длинный список вкладок прокручивается. Jafari Terminal: размеры десктопные, без мобильных
// брейкпоинтов (окно не уже 900 px, а `lg:` начинается с 1024 px) — те же, что у
// SegmentedTabs (v4, ADR-0037): весь ряд — один контрол полосы высотой `--h-control`
// (в строке — `--h-control-row`), дорожка 2 px, рамка внутренним кольцом, вкладки во всю
// высоту дорожки. Так вкладки встают в одну линию с кнопками и полями тулбара.
const Tabs = TabsPrimitive.Root;

function TabsList({ className, style, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  // Длинный список вкладок тянется мышью, у краёв затухает и знает, что прокручивается
  // (shared/lib/use-scroll-row).
  const row = useScrollRow<HTMLDivElement>();
  const small = useScopedControlSize() === 'sm';
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        'inline-flex max-w-full min-w-0 items-stretch gap-0.5 overflow-x-auto rounded-lg bg-muted/50 p-0.5 text-muted-foreground ring-1 ring-border ring-inset [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        small ? 'h-(--h-control-row)' : 'h-(--h-control)',
        row.overflowing && 'cursor-grab',
        row.dragging && 'cursor-grabbing select-none',
        className,
      )}
      style={{ maskImage: row.fadeMask, WebkitMaskImage: row.fadeMask, ...style }}
      {...props}
      ref={row.ref}
    />
  );
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        'inline-flex h-full shrink-0 cursor-pointer items-center justify-center gap-2 rounded-sm px-3 text-label whitespace-nowrap transition-[color,background-color] outline-none select-none hover:text-foreground focus-visible:ring-4 focus-visible:ring-ring/20 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm',
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('mt-4 outline-none', className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
