import { useState } from 'react';
import { CircleHelp, type LucideIcon } from 'lucide-react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { CARD_SURFACE } from './page';

export interface GuideStep {
  icon: LucideIcon;
  title: string;
  text: string;
}

/**
 * «How it works» of a member's own page: a button for the page header that opens
 * the steps in a dialog (a row of equal cards: icon chip, title, one sentence), so
 * the page itself is the table.
 */
export function GuideButton({
  title,
  subtitle,
  steps,
}: {
  title: string;
  subtitle?: string;
  steps: readonly GuideStep[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <CircleHelp aria-hidden />
        {t('guide.open')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="xl">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {subtitle ? (
              <DialogDescription>{subtitle}</DialogDescription>
            ) : (
              <DialogDescription className="sr-only">{title}</DialogDescription>
            )}
          </DialogHeader>
          <DialogBody>
            <ol className="grid gap-3 sm:grid-cols-3">
              {steps.map(({ icon: Icon, title: stepTitle, text }, index) => (
                <li
                  key={stepTitle}
                  data-slot="guide-step"
                  className={cn(
                    CARD_SURFACE,
                    'flex min-w-0 flex-col items-center gap-3 p-5 text-center',
                  )}
                >
                  <span className="relative flex size-12 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <Icon className="size-6" aria-hidden />
                    <span
                      aria-hidden
                      className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-primary text-[0.6875rem] font-semibold text-primary-foreground"
                    >
                      {index + 1}
                    </span>
                  </span>
                  <div className="flex min-w-0 flex-col gap-1">
                    <h3 className="text-sm leading-5 font-semibold">{stepTitle}</h3>
                    <p className="text-sm text-pretty text-muted-foreground">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
