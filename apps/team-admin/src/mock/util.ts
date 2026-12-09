import { TeamApiError } from '../api/errors';

export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Throws the error the real server would answer. */
export function fail(status: number, code: string, message: string): never {
  throw new TeamApiError(status, code, message);
}

/** RFC 3339 without milliseconds, as the server prints times in its English reasons. */
export function rfc3339(unix: number): string {
  return new Date(unix * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
