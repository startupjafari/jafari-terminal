import type { AuditQuery, Environment } from '@jafari-terminal/shared-types/team';

/** Order of the query-string keys: stable, so URLs are comparable in tests and logs. */
const KEYS = [
  'memberId',
  'serverId',
  'kind',
  'source',
  'environment',
  'from',
  'to',
  'cursor',
  'limit',
] as const satisfies readonly (keyof AuditQuery)[];

/** `AuditQuery` → `memberId=…&kind=…` (camelCase, as serde reads it); empty values are left out. */
export function auditQueryString(query: Partial<AuditQuery>): string {
  const params = new URLSearchParams();
  for (const key of KEYS) {
    const value = query[key];
    if (value === null || value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  return params.toString();
}

/** What the filter bar of the Audit screen holds (strings, as typed). */
export interface AuditFilters {
  memberId: string;
  serverId: string;
  kind: string;
  source: string;
  environment: string;
  /** `datetime-local` values in the browser's time zone. */
  from: string;
  to: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  memberId: '',
  serverId: '',
  kind: '',
  source: '',
  environment: '',
  from: '',
  to: '',
};

export function hasAuditFilters(f: AuditFilters): boolean {
  return Object.values(f).some((v) => v !== '');
}

/** `datetime-local` value → Unix seconds, or null when empty or unparsable. */
export function localInputToUnix(value: string): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Filter bar → the contract's `AuditQuery`. */
export function filtersToQuery(
  f: AuditFilters,
  page: { cursor?: string | null; limit?: number | null } = {},
): AuditQuery {
  const text = (v: string) => (v.trim() === '' ? null : v.trim());
  return {
    memberId: text(f.memberId),
    serverId: text(f.serverId),
    kind: text(f.kind),
    source: text(f.source),
    environment: (text(f.environment) as Environment | null) ?? null,
    from: localInputToUnix(f.from),
    to: localInputToUnix(f.to),
    cursor: page.cursor ?? null,
    limit: page.limit ?? null,
  };
}
