import type { ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';

import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { CodeBlock } from './copy';

/**
 * A secret the server answers once (a token, a certificate) in a modal window: the
 * warning, the value with its copy button, what else goes with it, and one way out —
 * «I saved it». Esc and a click outside do nothing, so it is not lost by accident.
 */
export function OneTimeSecretDialog({
  title,
  warning,
  value,
  copyLabel,
  doneLabel,
  onDone,
  children,
}: {
  title: string;
  warning: string;
  value: string;
  copyLabel: string;
  doneLabel: string;
  onDone: () => void;
  /** What goes with the secret: where to put it, a download. */
  children?: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent
        size="lg"
        showCloseButton={false}
        // The warning below is the description (an alert, read at once).
        aria-describedby={undefined}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <Alert variant="warning" role="alert">
            <TriangleAlert aria-hidden />
            <AlertDescription className="font-medium text-foreground">{warning}</AlertDescription>
          </Alert>
          <CodeBlock value={value} copyLabel={copyLabel} />
          {children}
        </DialogBody>
        <DialogFooter>
          <Button onClick={onDone}>{doneLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
