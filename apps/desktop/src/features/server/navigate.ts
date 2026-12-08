import { create } from 'zustand';

import { useLayout } from '../../stores/layout';

/**
 * Cross-module navigation inside one server tab (ТЗ §23, §32; ADR-0030).
 *
 * A module never reaches into another module's state: it calls
 * `openServerSection(tabId, intent)`. The target section reads the pending
 * intent with `useSectionIntent` and consumes it once (focus a row, pick a
 * sub-tab, prefill a filter). Intents are plain data, so a link from the
 * terminal (§23) and a link from another section (§32) look the same.
 *
 * Add a new kind here (one union member per target), never a free-form
 * string: the compiler then lists every place that must handle it.
 */
export type SectionIntent =
  | { section: 'overview' }
  | { section: 'files'; path?: string; select?: string }
  | { section: 'editor'; path: string; line?: number }
  | {
      section: 'docker';
      tab?: 'containers' | 'images' | 'volumes' | 'networks' | 'compose' | 'cleanup';
      /** Container id or name to select (and show its details). */
      container?: string;
      /** Show live resource usage (`docker stats`). */
      stats?: boolean;
    }
  | {
      section: 'logs';
      source?: LogIntentSource;
      // ── s7a: links ──
      /** The Log Viewer tab's title (the unit, the container's name …). */
      title?: string;
      // ── end s7a ──
    }
  | { section: 'services'; unit?: string }
  | { section: 'processes'; pid?: number; sort?: 'cpu' | 'memory' }
  | { section: 'storage'; path?: string; tab?: 'overview' | 'analyze' | 'docker' }
  | {
      section: 'network';
      tab?: 'overview' | 'ports' | 'diagnostics';
      port?: number;
      // ── s7a: links ──
      /** Prefill a diagnostics tool (the user runs it). */
      diag?: {
        tool: 'ping' | 'ports' | 'dns' | 'trace' | 'route' | 'tls';
        host: string;
        port?: number;
      };
      // ── end s7a ──
    }
  | { section: 'http'; url?: string }
  | { section: 'certs'; path?: string; host?: string; port?: number }
  | { section: 'firewall'; port?: number }
  | { section: 'users'; user?: string; path?: string }
  | {
      section: 'scheduler';
      tab?: 'cron' | 'timers' | 'calendar';
      // ── s7a: links ──
      /** A systemd timer to select (`apt-daily.timer`). */
      timer?: string;
      // ── end s7a ──
    }
  | { section: 'packages'; name?: string }
  | {
      section: 'k8s';
      kind?: string;
      namespace?: string;
      name?: string;
      // ── s7b: smart visualization ──
      /** kubeconfig context the command named (`kubectl --context …`). */
      context?: string;
      // ── end s7b ──
      // ── s7a: links ──
      /** Text for the list's filter (CronJob → its Jobs). */
      filter?: string;
      // ── end s7a ──
    }
  | {
      section: 'git';
      repo?: string;
      view?: 'changes' | 'diff' | 'log';
      // ── s7a: links ──
      /** A file of the repository (or any path inside it): its diff. */
      path?: string;
      // ── end s7a ──
    }
  | {
      section: 'db';
      connection?: string;
      // ── s7a: links ──
      /** Opens the new-connection form with these values (nothing is saved). */
      draft?: DbConnectionDraft;
      // ── end s7a ──
    };

// ── s7a: links ──
/** A connection form prefilled from elsewhere (a database container). */
export interface DbConnectionDraft {
  engine: 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | 'redis' | 'mongo';
  name?: string;
  host?: string;
  port?: number | null;
  user?: string;
  database?: string;
}
// ── end s7a ──

/** A log source the Log Viewer can open (mirrors its own source types). */
export type LogIntentSource =
  | { type: 'journal'; unit?: string | null }
  | { type: 'file'; path: string }
  | { type: 'container'; id: string }
  | { type: 'compose'; project: string }
  // ── s7a: links ──
  | { type: 'pod'; context?: string; namespace: string; pod: string; container?: string };
// ── end s7a ──

export type SectionId = SectionIntent['section'];

type Pending = { intent: SectionIntent; seq: number };

interface NavState {
  /** The latest unconsumed intent per terminal tab. */
  pending: Record<string, Pending>;
  seq: number;
}

const useNav = create<NavState>(() => ({ pending: {}, seq: 0 }));

/** Switches tab `tabId` to the intent's section and leaves the intent for it. */
export function openServerSection(tabId: string, intent: SectionIntent) {
  useNav.setState((s) => ({
    seq: s.seq + 1,
    pending: { ...s.pending, [tabId]: { intent, seq: s.seq + 1 } },
  }));
  useLayout.getState().setServerView(tabId, { section: intent.section });
  // ── s7a: links ──
  // The classic mode has no sections: a link shows its target, so it brings
  // the section bar back (the terminal stays mounted, as with the mode menu).
  const tab = useLayout.getState().layout.tabs.find((t) => t.id === tabId);
  if (tab?.kind === 'terminal' && tab.server?.mode === 'classic') {
    useLayout.getState().setServerView(tabId, { mode: 'visual' });
  }
  // ── end s7a ──
}

/**
 * The pending intent for `section` in `tabId`, if any. Call `consume` once
 * it is applied so a later re-render (or re-opening the section by hand)
 * does not apply it again.
 */
export function useSectionIntent<S extends SectionId>(
  tabId: string,
  section: S,
): { intent: Extract<SectionIntent, { section: S }> | null; consume: () => void } {
  const pending = useNav((s) => s.pending[tabId]);
  const intent =
    pending && pending.intent.section === section
      ? (pending.intent as Extract<SectionIntent, { section: S }>)
      : null;
  const seq = pending?.seq;
  return {
    intent,
    consume: () => {
      useNav.setState((s) => {
        if (s.pending[tabId]?.seq !== seq) return s;
        const rest = { ...s.pending };
        delete rest[tabId];
        return { pending: rest };
      });
    },
  };
}

/** Drops whatever is pending for a closed tab. */
export function forgetTabIntents(tabId: string) {
  useNav.setState((s) => {
    if (!s.pending[tabId]) return s;
    const rest = { ...s.pending };
    delete rest[tabId];
    return { pending: rest };
  });
}

/** Test helper: the raw pending intent of a tab. */
export const pendingIntent = (tabId: string) => useNav.getState().pending[tabId]?.intent ?? null;
