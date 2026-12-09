import type { ApiError } from '@jafari-terminal/shared-types/team';

import { hasMessage, t } from '../i18n';

/**
 * Codes of the contract (`ApiError.code`) plus the client-side ones:
 * `network` (no answer at all) and `unknown` (an answer without a usable body).
 */
export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'device_pending'
  | 'device_disabled'
  | 'no_access'
  | 'proof_rejected'
  | 'rate_limited'
  | 'device_mismatch'
  | 'not_ready'
  | 'internal'
  | 'network'
  | 'unknown'
  | (string & {});

/** A failed API call. `code` is stable; `message` is the server's English text. */
export class TeamApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;

  constructor(status: number, code: ApiErrorCode, message: string) {
    super(message);
    this.name = 'TeamApiError';
    this.status = status;
    this.code = code;
  }
}

/** Fallback code when a non-2xx answer carries no `ApiError` body. */
export function codeForStatus(status: number): ApiErrorCode {
  if (status === 400 || status === 422) return 'invalid';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'internal';
  return 'unknown';
}

function isApiErrorBody(body: unknown): body is ApiError {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as ApiError).code === 'string' &&
    typeof (body as ApiError).message === 'string'
  );
}

/** Maps a non-2xx response (already read as text) to a `TeamApiError`. */
export function errorFromResponse(status: number, bodyText: string): TeamApiError {
  let body: unknown;
  try {
    body = bodyText ? JSON.parse(bodyText) : undefined;
  } catch {
    body = undefined;
  }
  if (isApiErrorBody(body)) return new TeamApiError(status, body.code, body.message);
  return new TeamApiError(status, codeForStatus(status), `HTTP ${status}`);
}

export function isApiError(e: unknown, code?: ApiErrorCode): e is TeamApiError {
  return e instanceof TeamApiError && (code === undefined || e.code === code);
}

/**
 * Text to show for an error: our translation by `code`; for codes we have no
 * string for, the generic line plus the server's own message.
 */
export function errorMessage(e: unknown): string {
  if (e instanceof TeamApiError) {
    const key = `error.${e.code}`;
    if (hasMessage(key)) return t(key);
    return t('error.other', { message: e.message });
  }
  if (e instanceof Error) return t('error.other', { message: e.message });
  return t('error.unknown');
}

/**
 * The server's own English sentence of a refusal, for the few places where it
 * is the content (why a CA cannot be retired yet, why four-eyes cannot be
 * switched on); undefined for anything that is not such an answer.
 */
export function serverReason(e: unknown): string | undefined {
  return e instanceof TeamApiError && e.status >= 400 && e.status < 500 && e.code !== 'unknown'
    ? e.message
    : undefined;
}

/** Technical line for the «details» disclosure of an error state. */
export function errorDetails(e: unknown): string | undefined {
  if (e instanceof TeamApiError) return `${e.status || '—'} ${e.code}: ${e.message}`;
  if (e instanceof Error) return e.message;
  return undefined;
}
