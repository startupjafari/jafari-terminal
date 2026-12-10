import type { FormEvent, ReactNode } from 'react';

import { t } from '../i18n';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogSize,
} from '../ui/dialog';

/**
 * A modal form on the kit's Radix dialog: fixed header and footer, scrolling
 * body, Cancel + a named submit button of equal height on the right, the request
 * error above the footer.
 *
 * Width: `size` — `md` (512 px, a few fields in one column, default), `lg`
 * (672 px, two columns: wrap the fields in `FormGrid`), `xl` (896 px, a table or a
 * wizard). `wide` is the earlier name of `size="xl"`.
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
  size,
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
  size?: DialogSize;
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
      <DialogContent size={size ?? (wide ? 'xl' : 'md')}>
        <form className="flex min-h-0 flex-1 flex-col gap-5" onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? (
              <DialogDescription>{description}</DialogDescription>
            ) : (
              <DialogDescription className="sr-only">{title}</DialogDescription>
            )}
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">{children}</DialogBody>
          {error && (
            <Alert variant="destructive" className="shrink-0">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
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
