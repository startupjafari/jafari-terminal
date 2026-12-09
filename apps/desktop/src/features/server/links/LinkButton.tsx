import type { ReactNode } from 'react';

import { Button } from '../../../components/Button';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../shared/ui/tooltip';
import type { SectionIntent } from '../navigate';
import { followLink, openTerminalHere, useLinkReason, type LinkTarget } from './links';

interface Common {
  tabId: string;
  sessionId: string;
  label: string;
  icon?: ReactNode;
  /** `text`: an inline link inside a value (a PID, a unit name). */
  look?: 'button' | 'text';
  className?: string;
  children?: ReactNode;
}

/**
 * A link to another section (ТЗ §32): a button, or an inline text link. When
 * the target cannot open on this server it stays visible, greyed, with the
 * reason in its tooltip.
 */
export function LinkButton(
  props: Common & ({ intent: SectionIntent; dir?: never } | { dir: string; intent?: never }),
) {
  const target: LinkTarget = props.intent ? props.intent.section : 'terminal';
  const reason = useLinkReason(props.sessionId, target);
  const go = () => {
    if (reason) return;
    if (props.intent) followLink(props.tabId, props.sessionId, props.intent);
    else void openTerminalHere(props.tabId, props.sessionId, props.dir!);
  };
  const title = reason
    ? t('links.unavailable', { label: props.label, reason: t(reason) })
    : props.label;
  const node =
    props.look === 'text' ? (
      <button
        type="button"
        aria-disabled={reason !== null}
        aria-label={title}
        onClick={go}
        className={cn(
          'min-w-0 truncate text-left underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
          reason
            ? 'cursor-not-allowed text-muted-foreground no-underline'
            : 'text-primary hover:decoration-solid',
          props.className,
        )}
      >
        {props.children ?? props.label}
      </button>
    ) : (
      // Height from the area (ControlSizeProvider): bar-height in a toolbar,
      // row-height inside a table/list row.
      <Button
        icon={props.icon}
        aria-disabled={reason !== null}
        aria-label={reason ? title : undefined}
        onClick={go}
        className={cn(reason && 'cursor-not-allowed opacity-50', props.className)}
      >
        {props.children ?? props.label}
      </Button>
    );
  if (!reason) return node;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{node}</TooltipTrigger>
      <TooltipContent side="bottom">{title}</TooltipContent>
    </Tooltip>
  );
}
