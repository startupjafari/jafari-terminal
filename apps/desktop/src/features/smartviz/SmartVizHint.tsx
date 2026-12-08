import { useEffect, useState, type MouseEvent } from 'react';
import { BellOff, X } from 'lucide-react';

import { IconButton } from '../../components/Button';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { useSettings } from '../../stores/settings';
import { toast } from '../../stores/toasts';
import { openServerSection } from '../server/navigate';
import { sectionById } from '../server/sections';
import { kindLabel } from './kinds';
import { VIZ_EXAMPLES } from './match';
import { dismissSuggestion, muteKind, useSmartViz } from './store';

/** How long a suggestion stays when the pointer is not on it. */
export const HINT_TTL_MS = 15_000;

/** Keeps keyboard focus where it is (the terminal) when a chip button is pressed. */
const keepFocus = (e: MouseEvent) => e.preventDefault();

/**
 * The suggestion beside an SSH terminal (ТЗ §23): «open this in its
 * section». Never focused, never in the way of typing: it sits in a corner
 * of the terminal, announces itself politely to screen readers, and goes by
 * itself, on the next command, or when dismissed.
 */
export function SmartVizHint({ tabId, sessionId }: { tabId: string; sessionId: string }) {
  const s = useSmartViz((st) => st.bySession[sessionId]);
  const enabled = useSettings((st) => st.settings?.smartViz?.enabled ?? true);
  const [hover, setHover] = useState(false);
  const id = s?.id;
  const at = s?.at;
  // Restarts when the pointer leaves: what was read stays until then.
  const [shownAt, setShownAt] = useState(0);

  useEffect(() => {
    if (id === undefined || at === undefined || hover) return;
    // Counted from when it was made or the pointer left, whichever is later:
    // a chip made while the tab showed no chips (classic mode) is not shown late.
    const left = HINT_TTL_MS - (Date.now() - Math.max(at, shownAt));
    const timer = setTimeout(() => dismissSuggestion(sessionId), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [id, at, hover, shownAt, sessionId]);

  if (!s || !enabled) return null;
  const def = sectionById(s.intent.section);
  const Icon = def.icon;
  const command = VIZ_EXAMPLES[s.kind];
  const target = kindLabel(s.kind);

  const open = () => {
    dismissSuggestion(sessionId);
    openServerSection(tabId, s.intent);
  };
  const mute = () => {
    muteKind(s.kind).then(
      () => toast.info(t('smartviz.muted', { command })),
      (e: unknown) => toast.error(describeError(e)),
    );
  };

  return (
    <div
      role="status"
      aria-label={t('smartviz.region')}
      data-testid="smartviz-hint"
      className="absolute right-3 bottom-3 z-20 flex max-w-[min(36rem,calc(100%-1.5rem))] items-center gap-1 rounded-xl border border-border bg-card/95 py-1 pr-1 pl-1 shadow-lg backdrop-blur-sm"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setShownAt(Date.now());
      }}
    >
      <button
        type="button"
        onMouseDown={keepFocus}
        onClick={open}
        title={t('smartviz.openHint')}
        className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-body transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Icon className="size-(--icon) shrink-0 text-primary" aria-hidden />
        <span className="shrink-0 font-medium">{t('smartviz.open', { target })}</span>
        {s.detail && (
          <span className="min-w-0 truncate font-mono text-caption text-muted-foreground">
            {s.detail}
          </span>
        )}
      </button>
      <IconButton
        label={t('smartviz.mute', { command })}
        icon={<BellOff className="size-(--icon)" />}
        onMouseDown={keepFocus}
        onClick={mute}
      />
      <IconButton
        label={t('smartviz.dismiss')}
        icon={<X className="size-(--icon)" />}
        onMouseDown={keepFocus}
        onClick={() => dismissSuggestion(sessionId)}
      />
    </div>
  );
}
