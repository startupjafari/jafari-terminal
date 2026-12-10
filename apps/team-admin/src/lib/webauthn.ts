import type {
  WebauthnAssertionCredential,
  WebauthnCreationOptions,
  WebauthnRegistrationCredential,
  WebauthnRequestOptions,
} from '@jafari-terminal/shared-types/team';

import { MOCK_MODE } from '../api';

/**
 * The browser side of security keys (WebAuthn). The Team Server sends and
 * expects byte values as base64url without padding
 * (crates/jafari-team-proto/src/webauthn.rs); the browser API wants
 * `ArrayBuffer`s. Nothing here verifies anything: the server does.
 */
export interface Authenticator {
  /** Whether this browser can talk to security keys at all. */
  available(): boolean;
  /** Signs a sign-in challenge (`navigator.credentials.get`). */
  get(options: WebauthnRequestOptions): Promise<WebauthnAssertionCredential>;
  /** Makes a new key pair (`navigator.credentials.create`). */
  create(options: WebauthnCreationOptions): Promise<WebauthnRegistrationCredential>;
}

export function fromB64url(text: string): ArrayBuffer {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out.buffer;
}

export function toB64url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let raw = '';
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The `publicKey` argument of `navigator.credentials.get`. */
export function requestOptions(o: WebauthnRequestOptions): PublicKeyCredentialRequestOptions {
  return {
    challenge: fromB64url(o.challenge),
    rpId: o.rpId,
    timeout: o.timeout,
    userVerification: o.userVerification as UserVerificationRequirement,
    allowCredentials: o.allowCredentials.map((c) => ({
      type: 'public-key',
      id: fromB64url(c.id),
    })),
  };
}

/** The `publicKey` argument of `navigator.credentials.create`. */
export function creationOptions(o: WebauthnCreationOptions): PublicKeyCredentialCreationOptions {
  return {
    challenge: fromB64url(o.challenge),
    rp: o.rp,
    user: { id: fromB64url(o.user.id), name: o.user.name, displayName: o.user.displayName },
    pubKeyCredParams: o.pubKeyCredParams.map((p) => ({ type: 'public-key', alg: p.alg })),
    timeout: o.timeout,
    attestation: 'none',
    authenticatorSelection: {
      userVerification: o.authenticatorSelection.userVerification as UserVerificationRequirement,
      residentKey: o.authenticatorSelection.residentKey as ResidentKeyRequirement,
      requireResidentKey: o.authenticatorSelection.requireResidentKey,
    },
    excludeCredentials: o.excludeCredentials.map((c) => ({
      type: 'public-key',
      id: fromB64url(c.id),
    })),
  };
}

/** The real thing: the browser's WebAuthn API. */
export function browserAuthenticator(
  credentials: CredentialsContainer | undefined = typeof navigator === 'undefined'
    ? undefined
    : navigator.credentials,
): Authenticator {
  const supported = () =>
    credentials !== undefined &&
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function';
  return {
    available: supported,
    async get(o) {
      if (!credentials) throw new Error('WebAuthn is not available');
      const cred = (await credentials.get({ publicKey: requestOptions(o) })) as PublicKeyCredential;
      const r = cred.response as AuthenticatorAssertionResponse;
      return {
        id: toB64url(cred.rawId),
        response: {
          clientDataJSON: toB64url(r.clientDataJSON),
          authenticatorData: toB64url(r.authenticatorData),
          signature: toB64url(r.signature),
        },
      };
    },
    async create(o) {
      if (!credentials) throw new Error('WebAuthn is not available');
      const cred = (await credentials.create({
        publicKey: creationOptions(o),
      })) as PublicKeyCredential;
      const r = cred.response as AuthenticatorAttestationResponse;
      return {
        id: toB64url(cred.rawId),
        response: {
          clientDataJSON: toB64url(r.clientDataJSON),
          attestationObject: toB64url(r.attestationObject),
        },
      };
    },
  };
}

/**
 * Mock mode only: an authenticator that answers at once with placeholder
 * bytes. The fake API checks the challenge and the key id, nothing else.
 */
export function mockAuthenticator(): Authenticator {
  const clientData = (challenge: string) =>
    toB64url(new TextEncoder().encode(JSON.stringify({ challenge })));
  return {
    available: () => true,
    get: (o) =>
      Promise.resolve({
        id: o.allowCredentials[0]?.id ?? '',
        response: {
          clientDataJSON: clientData(o.challenge),
          authenticatorData: 'AA',
          signature: 'AA',
        },
      }),
    create: (o) =>
      Promise.resolve({
        id: toB64url(crypto.getRandomValues(new Uint8Array(16))),
        response: { clientDataJSON: clientData(o.challenge), attestationObject: 'AA' },
      }),
  };
}

/** What the screens use unless a test hands them one. */
export function defaultAuthenticator(): Authenticator {
  return MOCK_MODE ? mockAuthenticator() : browserAuthenticator();
}

/**
 * The challenge a client-data JSON (base64url) answers, or null. The fake API
 * uses it; the real server parses the JSON itself.
 */
export function clientChallenge(clientDataJSON: string): string | null {
  try {
    const text = new TextDecoder().decode(fromB64url(clientDataJSON));
    const parsed = JSON.parse(text) as { challenge?: unknown };
    return typeof parsed.challenge === 'string' ? parsed.challenge : null;
  } catch {
    return null;
  }
}
