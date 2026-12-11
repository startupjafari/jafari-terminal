import { describe, expect, it, vi } from 'vitest';

import { setLocale } from '../i18n';
import { codeForStatus, errorFromResponse, errorMessage, TeamApiError } from './errors';
import { createHttpApi } from './http';
import { CSRF_HEADER } from './routes';

function json(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setup(...responses: (Response | Error)[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const r of responses) {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
    else fetchMock.mockResolvedValueOnce(r);
  }
  const onUnauthorized = vi.fn();
  const api = createHttpApi({ fetch: fetchMock, onUnauthorized });
  const call = (n = 0) => {
    const [url, init] = fetchMock.mock.calls[n] ?? [];
    return {
      url: String(url),
      init: init as RequestInit,
      headers: init?.headers as Record<string, string>,
    };
  };
  return { api, fetchMock, onUnauthorized, call };
}

describe('error mapping', () => {
  it('uses the code and message of an ApiError body', () => {
    const e = errorFromResponse(409, JSON.stringify({ code: 'conflict', message: 'Login taken' }));
    expect(e).toBeInstanceOf(TeamApiError);
    expect(e).toMatchObject({ status: 409, code: 'conflict', message: 'Login taken' });
  });

  it('falls back to a code by status when the body is not an ApiError', () => {
    expect(errorFromResponse(502, '<html>Bad gateway</html>').code).toBe('internal');
    expect(errorFromResponse(403, '').code).toBe('forbidden');
    expect(errorFromResponse(404, '{"oops":1}').code).toBe('not_found');
    expect(codeForStatus(401)).toBe('unauthorized');
    expect(codeForStatus(422)).toBe('invalid');
    expect(codeForStatus(429)).toBe('rate_limited');
    expect(codeForStatus(418)).toBe('unknown');
  });

  it('translates known codes and keeps the server text for unknown ones', () => {
    expect(errorMessage(new TeamApiError(403, 'forbidden', 'nope'))).toBe(
      'You do not have permission to do this.',
    );
    expect(errorMessage(new TeamApiError(400, 'weird_new_code', 'Something specific'))).toBe(
      'Could not complete: Something specific',
    );
    setLocale('ru');
    expect(errorMessage(new TeamApiError(429, 'rate_limited', 'slow down'))).toBe(
      'Слишком много запросов. Подождите немного и повторите.',
    );
  });
});

describe('HTTP client', () => {
  it('sends cookies and no CSRF header on reads', async () => {
    const { api, call } = setup(json(200, { apiVersion: 1 }));
    await api.meta();
    expect(call().url).toBe('/api/v1/meta');
    expect(call().init.method).toBe('GET');
    expect(call().init.credentials).toBe('same-origin');
    expect(call().headers[CSRF_HEADER]).toBeUndefined();
    expect(call().headers['X-Requested-With']).toBeUndefined();
  });

  it('fetches the CSRF token of an existing session before the first mutation', async () => {
    const { api, call, fetchMock } = setup(
      json(200, { csrfToken: 'tok-1' }),
      json(200, { id: 'm1' }),
      json(200, { id: 'd1' }),
    );
    await api.patchMember('m 1', { displayName: null, role: 'admin', active: null });
    expect(call(0).url).toBe('/api/v1/auth/csrf');
    expect(call(0).init.method).toBe('GET');
    expect(call(1).url).toBe('/api/v1/admin/members/m%201');
    expect(call(1).init.method).toBe('PATCH');
    expect(call(1).headers[CSRF_HEADER]).toBe('tok-1');
    expect(call(1).headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(call(1).init.body))).toEqual({
      displayName: null,
      role: 'admin',
      active: null,
    });

    // The token is reused: no second fetch of it.
    await api.approveDevice('d1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(call(2).url).toBe('/api/v1/admin/devices/d1/approve');
    expect(call(2).init.method).toBe('POST');
    expect(call(2).headers[CSRF_HEADER]).toBe('tok-1');
    expect(call(2).init.body).toBeUndefined();
  });

  it('takes the CSRF token from a successful sign-in', async () => {
    const { api, call, fetchMock } = setup(
      json(200, { status: 'ok', totpEnrollment: null, csrfToken: 'tok-login' }),
      json(204, undefined),
    );
    const answer = await api.loginLocal({
      email: 'a@b.c',
      password: 'x',
      totp: '123456',
      login: null,
    });
    expect(answer.status).toBe('ok');
    // The sign-in itself has no session yet: no token is fetched or sent.
    expect(call(0).url).toBe('/api/v1/auth/local');
    expect(call(0).headers[CSRF_HEADER]).toBeUndefined();

    await api.logout();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(call(1).url).toBe('/api/v1/auth/logout');
    expect(call(1).headers[CSRF_HEADER]).toBe('tok-login');
  });

  it('does not keep a token from a sign-in step that is not finished', async () => {
    const { api, call } = setup(
      json(200, { status: 'totp_required', totpEnrollment: null, csrfToken: null }),
      json(200, { csrfToken: 'tok-2' }),
      json(204, undefined),
    );
    await api.loginLocal({ email: 'a@b.c', password: 'x', totp: null, login: null });
    await api.deleteGroup('g1');
    expect(call(1).url).toBe('/api/v1/auth/csrf');
    expect(call(2).init.method).toBe('DELETE');
    expect(call(2).headers[CSRF_HEADER]).toBe('tok-2');
  });

  it('refreshes a stale CSRF token once and repeats the request', async () => {
    const { api, call, fetchMock } = setup(
      json(200, { csrfToken: 'old' }),
      json(403, { code: 'forbidden', message: 'missing or wrong CSRF token' }),
      json(200, { csrfToken: 'new' }),
      json(204, undefined),
    );
    await api.deletePolicy('p1');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(call(1).headers[CSRF_HEADER]).toBe('old');
    expect(call(3).headers[CSRF_HEADER]).toBe('new');
  });

  it('does not repeat a request refused for another reason', async () => {
    const { api, fetchMock } = setup(
      json(200, { csrfToken: 'tok' }),
      json(403, { code: 'forbidden', message: 'the owner only' }),
    );
    await expect(api.deleteServer('s1')).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('changes an initial password without a session', async () => {
    const { api, call, fetchMock } = setup(json(204, undefined));
    await api.changeLocalPassword({
      email: 'a@b.c',
      currentPassword: 'initial-1',
      newPassword: 'a much longer one',
      totp: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(call().url).toBe('/api/v1/auth/local/password');
    expect(call().init.method).toBe('POST');
    expect(call().headers[CSRF_HEADER]).toBeUndefined();
  });

  it('resets credentials with POST on the member', async () => {
    const { api, call } = setup(json(200, { csrfToken: 't' }), json(200, { id: 'm1' }));
    await api.resetMemberCredentials('m1', { initialPassword: 'temp-pass-1' });
    expect(call(1).url).toBe('/api/v1/admin/members/m1/reset-credentials');
    expect(call(1).init.method).toBe('POST');
    expect(JSON.parse(String(call(1).init.body))).toEqual({ initialPassword: 'temp-pass-1' });
  });

  it('throws a TeamApiError with the server code', async () => {
    const { api, onUnauthorized } = setup(
      json(403, { code: 'forbidden', message: 'administrators only' }),
    );
    await expect(api.listMembers()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('reports a 401 as the end of the session', async () => {
    const { api, onUnauthorized } = setup(
      json(401, { code: 'unauthorized', message: 'sign in first' }),
    );
    await expect(api.listServers()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('does not treat a wrong password as a lost session', async () => {
    const { api, onUnauthorized, call } = setup(
      json(401, { code: 'unauthorized', message: 'wrong email, password or code' }),
    );
    await expect(
      api.loginLocal({ email: 'a@b.c', password: 'x', totp: null, login: null }),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(call().url).toBe('/api/v1/auth/local');
    expect(JSON.parse(String(call().init.body)).login).toBeNull();
  });

  it('maps a failed fetch to the network code', async () => {
    const { api } = setup(new TypeError('Failed to fetch'));
    await expect(api.meta()).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('reads a list given as a bare array', async () => {
    const { api } = setup(json(200, [{ id: 'g1' }, { id: 'g2' }]));
    await expect(api.listGroups()).resolves.toHaveLength(2);
  });

  it('puts the audit filters into the query string', async () => {
    const { api, call } = setup(json(200, { items: [], next: null }));
    await api.audit({ source: 'client', environment: 'production', limit: 50, memberId: null });
    expect(call().url).toBe('/api/v1/admin/audit?source=client&environment=production&limit=50');
  });
});
