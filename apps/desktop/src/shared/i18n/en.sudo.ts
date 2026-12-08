import type { sudoRu } from './ru.sudo';

export const sudoEn: Record<keyof typeof sudoRu, string> = {
  'sudo.label': 'Privileges',
  'sudo.none': 'Without sudo',
  'sudo.nonInteractive': 'sudo, no password',
  'sudo.ctl.password': 'sudo with password',
  'sudo.passwordField': 'sudo password',
  'sudo.passwordHint':
    'One per connection: kept in memory while the session is open; never saved or logged.',
  'sudo.ctl.root': 'Logged in as root',
  'sudo.ctl.unavailable': 'No sudo on the server',
};
