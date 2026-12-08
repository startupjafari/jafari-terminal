import { toIpcError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';

/** `kubectl get`'s AGE column: `45s`, `12m`, `5h`, `3d`, `2y`. */
export function age(from: number | null | undefined, now: number): string {
  if (from == null) return '—';
  const s = Math.max(0, Math.floor((now - from) / 1000));
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 730) return `${d}d`;
  return `${Math.floor(d / 365)}y`;
}

/** A duration, `kubectl get jobs` style: `11s`, `3m4s`, `2h5m`. */
export function duration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ''}`;
}

const UNITS = ['B', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi'];

/** Binary units as Kubernetes writes them: `64Mi`, `1.5Gi`. */
export function bytes(n: number | null | undefined): string {
  if (n == null) return '—';
  let v = n;
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const text = i === 0 || v >= 100 ? Math.round(v).toString() : v.toFixed(1).replace(/\.0$/, '');
  return `${text}${UNITS[i]}`;
}

/** CPU: millicores below a core (`250m`), cores above (`2`, `1.5`). */
export function cpu(millis: number | null | undefined): string {
  if (millis == null) return '—';
  if (millis < 1000) return `${millis}m`;
  return (millis / 1000).toFixed(2).replace(/\.?0+$/, '');
}

/** What the section says for a `k8s.*` error code. */
const PROBLEM_TEXT: Record<string, MessageKey> = {
  'k8s.no_kubectl': 'k8s.problem.noKubectl',
  'k8s.no_config': 'k8s.problem.noConfig',
  'k8s.kubeconfig_denied': 'k8s.problem.kubeconfigDenied',
  'k8s.no_context': 'k8s.problem.noContext',
  'k8s.unreachable': 'k8s.problem.unreachable',
  'k8s.unauthorized': 'k8s.problem.unauthorized',
  'k8s.forbidden': 'k8s.problem.forbidden',
  'k8s.not_found': 'k8s.problem.notFound',
  'k8s.no_metrics': 'k8s.problem.noMetrics',
  'k8s.no_helm': 'k8s.problem.noHelm',
  'k8s.conflict': 'k8s.problem.conflict',
  'k8s.invalid': 'k8s.problem.invalid',
  'k8s.failed': 'k8s.problem.failed',
  'k8s.too_large': 'k8s.problem.tooLarge',
  'k8s.bad_output': 'k8s.problem.badOutput',
  'remote.sudo_denied': 'k8s.problem.sudoDenied',
  'remote.timeout': 'k8s.problem.timeout',
  'remote.cancelled': 'k8s.problem.cancelled',
};

/** `kind` of a K8sProblem (camelCase) → its `k8s.*` error code. */
export function problemCode(kind: string): string {
  return `k8s.${kind.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
}

export interface Problem {
  code: string;
  /** What it means, in the UI language. */
  title: string;
  /** kubectl's own words (or the engine's). */
  detail: string;
}

/** An error from a k8s command, explained. */
export function explain(e: unknown): Problem {
  const err = toIpcError(e);
  const key = PROBLEM_TEXT[err.code];
  return {
    code: err.code,
    title: key ? t(key) : t('k8s.problem.failed'),
    detail: err.message,
  };
}

/** A problem the overview reported (`K8sProblem`), explained. */
export function explainProblem(p: { kind: string; message: string }): Problem {
  const code = problemCode(p.kind);
  const key = PROBLEM_TEXT[code];
  return { code, title: key ? t(key) : t('k8s.problem.failed'), detail: p.message };
}

/** One line for a toast. */
export function problemLine(e: unknown): string {
  const p = explain(e);
  return p.detail && p.detail !== p.title ? `${p.title}: ${p.detail}` : p.title;
}
