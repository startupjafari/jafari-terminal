import type { sudoRu } from './ru.sudo';

export const sudoEn: Record<keyof typeof sudoRu, string> = {
  'sudo.label': 'Privileges',
  'sudo.none': 'Without sudo',
  'sudo.nonInteractive': 'sudo, no password',
  'sudo.password': 'sudo with password',
  'sudo.passwordField': 'sudo password',
  'sudo.passwordHint': 'Kept only while the section is open; never saved or logged.',
  'sudo.root': 'Logged in as root',
  'sudo.unavailable': 'No sudo on the server',
};
