import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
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

/** A technical value (key, command, config lines) in a mono block with a copy button. */
export function CodeBlock({
  value,
  copyLabel,
  className,
}: {
  value: string;
  copyLabel: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-start gap-2 rounded-lg border border-border bg-muted/50 py-1 pr-1 pl-3',
        className,
      )}
    >
      <pre className="min-w-0 flex-1 py-1 font-mono text-mono break-all whitespace-pre-wrap">
        {value}
      </pre>
      <CopyIconButton value={value} label={copyLabel} />
    </div>
  );
}
