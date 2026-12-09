import type { FormEvent, ReactNode } from 'react';

import { t } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

/**
 * A modal form on the kit's Radix dialog: fixed header and footer, scrolling
 * body, Cancel + a named submit button, the request error above the footer.
 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  submitVariant = 'default',
  busy,
  error,
  onSubmit,
  wide,
  children,
  hideSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  submitVariant?: 'default' | 'destructive';
  busy?: boolean;
  error?: string;
  onSubmit: () => void;
  wide?: boolean;
  children: ReactNode;
  /** A dialog that only shows a result (a generated token): just «Close». */
  hideSubmit?: boolean;
}) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!busy) onSubmit();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent className={cn(wide && 'max-w-3xl')}>
        <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? (
              <DialogDescription>{description}</DialogDescription>
            ) : (
              <DialogDescription className="sr-only">{title}</DialogDescription>
            )}
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">{children}</DialogBody>
          {error && (
            <p role="alert" className="shrink-0 text-body text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {hideSubmit ? t('common.close') : t('common.cancel')}
            </Button>
            {!hideSubmit && (
              <Button type="submit" variant={submitVariant} loading={busy}>
                {submitLabel}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
