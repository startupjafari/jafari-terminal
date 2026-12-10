import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '../lib/utils';
import { PanelGrid } from './layout';
import { CARD_SURFACE, Section } from './page';

export interface GuideStep {
  icon: LucideIcon;
  title: string;
  text: string;
}

/**
 * «How it works» under a short list: a titled row of equal cards, one per step
 * (icon chip, title, one sentence, centred). On a member's own pages the list has a
 * couple of rows, so with `fill` the cards take the rest of the page down to the
 * bottom gutter and the free height is shared by all of them, instead of lying as a
 * void under the table.
 */
export function GuidePanel({
  title,
  subtitle,
  steps,
  actions,
  fill = false,
}: {
  title: string;
  subtitle?: string;
  steps: readonly GuideStep[];
  /** The right side of the heading (a counter). */
  actions?: ReactNode;
  /** The cards stretch to the bottom of the page. */
  fill?: boolean;
}) {
  return (
    <Section
      title={title}
      description={subtitle}
      actions={actions}
      className={cn(fill && 'flex-[1_0_auto]')}
    >
      <PanelGrid columns={3} minWidth={240} fill={fill}>
        {steps.map(({ icon: Icon, title: stepTitle, text }) => (
          <div
            key={stepTitle}
            data-slot="guide-step"
            className={cn(
              CARD_SURFACE,
              'flex h-full min-w-0 flex-col items-center justify-center gap-3 p-6 text-center',
            )}
          >
            <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Icon className="size-6" aria-hidden />
            </span>
            <div className="flex max-w-xs min-w-0 flex-col gap-1">
              <h3 className="text-sm leading-5 font-semibold">{stepTitle}</h3>
              <p className="text-sm text-pretty text-muted-foreground">{text}</p>
            </div>
          </div>
        ))}
      </PanelGrid>
    </Section>
  );
}
