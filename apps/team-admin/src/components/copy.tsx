import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { toast } from 'sonner';

import { t } from '../i18n';
import { copyText } from '../lib/clipboard';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import { IconButton } from '../ui/icon-button';

function useCopy(value: string) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (await copyText(value)) {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error(t('copy.failed'));
    }
  };
  return { copied, copy };
}

/** Icon-only copy button; `label` names what is copied («Copy fingerprint»). */
export function CopyIconButton({ value, label }: { value: string; label: string }) {
  const { copied, copy } = useCopy(value);
  return (
    <IconButton
      size="sm"
      label={copied ? t('copy.done') : label}
      icon={copied ? <Check className="text-success" /> : <Copy />}
      onClick={() => void copy()}
    />
  );
}

export function CopyButton({ value, label }: { value: string; label?: string }) {
  const { copied, copy } = useCopy(value);
  return (
    <Button variant="outline" onClick={() => void copy()}>
      {copied ? <Check className="text-success" aria-hidden /> : <Copy aria-hidden />}
      {copied ? t('copy.done') : (label ?? t('copy.action'))}
    </Button>
  );
}

/** Saves `value` as a text file (a certificate to keep offline, for example). */
export function DownloadButton({
  value,
  filename,
  label,
}: {
  value: string;
  filename: string;
  label: string;
}) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${value}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Button variant="outline" onClick={download}>
      <Download aria-hidden />
      {label}
    </Button>
  );
}

/**
 * A technical value (key, command, config lines) in a mono block with a copy
 * button. `wrap={false}` keeps lines as they are (a multi-line shell command:
 * a wrapped line would read as two) and scrolls sideways instead.
 */
export function CodeBlock({
  value,
  copyLabel,
  className,
  wrap = true,
  label,
}: {
  value: string;
  copyLabel: string;
  className?: string;
  wrap?: boolean;
  /** Accessible name of the block (it is focusable when it scrolls). */
  label?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-start gap-2 rounded-xl border border-border bg-muted/50 py-1 pr-1 pl-3.5',
        className,
      )}
    >
      <pre
        tabIndex={wrap ? undefined : 0}
        aria-label={label}
        className={cn(
          'min-w-0 flex-1 py-1.5 font-mono text-mono',
          wrap
            ? 'break-all whitespace-pre-wrap'
            : 'overflow-x-auto rounded-md whitespace-pre outline-none focus-visible:ring-4 focus-visible:ring-ring/20',
        )}
      >
        {value}
      </pre>
      <CopyIconButton value={value} label={copyLabel} />
    </div>
  );
}
