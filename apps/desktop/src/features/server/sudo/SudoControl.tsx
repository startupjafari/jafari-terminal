import { useState } from 'react';
import { KeyRound } from 'lucide-react';

import { Choice } from '../../../components/Choice';
import { Input } from '../../../shared/ui/input';
import { t, type MessageKey } from '../../../shared/i18n';
import { sudoModes, type SudoMode, type SudoState } from './sudo';

const LABELS: Record<SudoMode, MessageKey> = {
  none: 'sudo.none',
  nonInteractive: 'sudo.nonInteractive',
  password: 'sudo.ctl.password',
};

/**
 * The one control for how a server's commands get root (ADR-0034): as the
 * login user, `sudo -n`, or `sudo -S` with a password typed here. The choice
 * is the connection's (every section sees the same); the password stays in
 * memory until the session closes and goes to the server on stdin per call.
 * Only the modes the server supports are offered (ТЗ §25).
 */
export function SudoControl({ sudo, disabled }: { sudo: SudoState; disabled?: boolean }) {
  // The password is committed on Enter or when the field is left, not per
  // keystroke: a half-typed password must not reach sudo (a failed attempt
  // each time, in the server's auth log).
  const [draft, setDraft] = useState(sudo.password);
  // Follows a password changed elsewhere (forgotten, typed in another section).
  const [seen, setSeen] = useState(sudo.password);
  if (seen !== sudo.password) {
    setSeen(sudo.password);
    setDraft(sudo.password);
  }
  const commit = () => {
    if (draft !== sudo.password) sudo.setPassword(draft);
  };
  if (sudo.access === 'root') {
    return <span className="text-caption text-muted-foreground">{t('sudo.ctl.root')}</span>;
  }
  const unavailable = sudo.access === 'unavailable';
  const modes = sudoModes(sudo.access);
  return (
    <div
      className="flex items-center gap-2"
      title={unavailable ? t('sudo.ctl.unavailable') : undefined}
    >
      <KeyRound size={16} className="shrink-0 text-muted-foreground" aria-hidden />
      {/* Bar-height (default) controls: it sits in panel headers and toolbars. */}
      <Choice
        label={t('sudo.label')}
        value={modes.includes(sudo.mode) ? sudo.mode : 'none'}
        onChange={sudo.setMode}
        options={modes.map((value) => ({ value, label: t(LABELS[value]) }))}
        disabled={disabled || unavailable}
        className="w-44"
      />
      {sudo.mode === 'password' && !unavailable && (
        <Input
          type="password"
          autoComplete="off"
          aria-label={t('sudo.passwordField')}
          title={t('sudo.passwordHint')}
          placeholder={t('sudo.passwordField')}
          className="w-40"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
          }}
        />
      )}
    </div>
  );
}
