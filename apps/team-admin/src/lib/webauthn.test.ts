import { describe, expect, it } from 'vitest';

import { clientChallenge, fromB64url, requestOptions, toB64url } from './webauthn';

describe('WebAuthn byte helpers', () => {
  it('round-trips base64url without padding', () => {
    for (const len of [0, 1, 2, 3, 31, 32, 33]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + 250) % 256);
      const text = toB64url(bytes);
      expect(text).not.toMatch(/[+/=]/);
      expect(new Uint8Array(fromB64url(text))).toEqual(bytes);
    }
  });

  it('turns the server options into the browser options', () => {
    const o = requestOptions({
      challenge: 'AQID',
      rpId: 'team.acme.test',
      timeout: 300000,
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: '_-8' }],
    });
    expect(new Uint8Array(o.challenge as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(o.rpId).toBe('team.acme.test');
    expect(o.userVerification).toBe('required');
    expect(new Uint8Array(o.allowCredentials![0]!.id as ArrayBuffer)).toEqual(
      new Uint8Array([255, 239]),
    );
  });

  it('reads the challenge out of client data, and nothing out of garbage', () => {
    const cd = toB64url(new TextEncoder().encode('{"type":"webauthn.get","challenge":"abc"}'));
    expect(clientChallenge(cd)).toBe('abc');
    expect(clientChallenge('***')).toBeNull();
    expect(clientChallenge(toB64url(new TextEncoder().encode('{}')))).toBeNull();
  });
});
