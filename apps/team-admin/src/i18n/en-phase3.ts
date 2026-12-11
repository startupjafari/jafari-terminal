import type { ruPhase3 } from './ru-phase3';

/** English strings of phase 3 screens: the same keys as `ruPhase3`. */
export const enPhase3: Record<keyof typeof ruPhase3, string> = {
  'login.key.use': 'Sign in with a security key',
  'login.key.waiting': 'Touch your key or confirm the sign-in on your device…',
  'login.key.failed':
    'The key did not answer or the sign-in was cancelled. Type the code from your app or start over: each request to the key works once.',
  'login.key.refused': 'The key was not accepted. Type the code from your app or start over.',
  'nav.myKeys': 'Security keys',
  'myKeys.subtitle':
    'Hardware keys and passkeys: a second factor in place of the code from your app. The app code keeps working.',
  'myKeys.add': 'Add a key',
  'myKeys.empty.title': 'No keys yet',
  'myKeys.empty.description':
    'Add a YubiKey, a Titan key or a device passkey: signing in becomes resistant to phishing.',
  'myKeys.col.name': 'Name',
  'myKeys.col.algorithm': 'Algorithm',
  'myKeys.col.added': 'Added',
  'myKeys.col.lastUsed': 'Last sign-in',
  'myKeys.col.verification': 'Owner check',
  'myKeys.verified': 'PIN or biometrics',
  'myKeys.presence': 'touch only',
  'myKeys.never': 'never used',
  'myKeys.remove': 'Remove',
  'myKeys.remove.title': 'Remove the key “{name}”?',
  'myKeys.remove.effect':
    'You will no longer sign in with this key. The app code and other keys stay.',
  'myKeys.remove.confirm': 'Remove the key',
  'myKeys.removed': 'The key “{name}” was removed',
  'myKeys.added': 'The key “{name}” was added',
  'myKeys.dialog.title': 'New security key',
  'myKeys.dialog.lead':
    'Confirm it is you with the code from your app, then touch the key when the browser asks.',
  'myKeys.dialog.name': 'Key name',
  'myKeys.dialog.nameHint': 'For example “YubiKey 5C on the keyring”. Up to 64 characters.',
  'myKeys.dialog.submit': 'Add',
  'myKeys.dialog.nameRequired': 'Name the key.',
  'myKeys.dialog.waiting': 'Touch your key or confirm on your device…',
  'myKeys.dialog.cancelled': 'The key did not answer or adding was cancelled. Try again.',
  'myKeys.unsupported':
    'This browser cannot talk to security keys (WebAuthn). Open the console in a current Chrome, Firefox, Safari or Edge.',
  'myKeys.handoff':
    'Keys are added in a browser sign-in with your password. A session opened from Jafari Terminal does not change them.',
  'myKeys.localOnly':
    'Security keys are for local accounts. With SSO the second factor is set up at your identity provider.',
  'myKeys.limit': 'At most 10 keys per member.',
};
