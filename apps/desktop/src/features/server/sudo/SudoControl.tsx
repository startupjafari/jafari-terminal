import { KeyRound } from 'lucide-react';

import { Choice } from '../../../components/Choice';
import { Input } from '../../../shared/ui/input';
import { t } from '../../../shared/i18n';
import type { SudoMode, SudoState } from './sudo';

/**
 * Picks how the section's commands get root: as the login user, `sudo -n`,
 * or `sudo -S` with a password typed here (sent on stdin per call).
 */
export function SudoControl({ sudo, disabled }: { sudo: SudoState; disabled?: boolean }) {
  if (sudo.access === 'root') {
    return <span className="text-caption text-muted-foreground">{t('sudo.ctl.root')}</span>;
  }
  const options: { value: SudoMode; label: string }[] = [
    { value: 'none', label: t('sudo.none') },
    { value: 'nonInteractive', label: t('sudo.nonInteractive') },
    { value: 'password', label: t('sudo.ctl.password') },
  ];
  return (
    <div className="flex items-center gap-2">
      <KeyRound size={16} className="shrink-0 text-muted-foreground" aria-hidden />
      <Choice
        size="sm"
        label={t('sudo.label')}
        value={sudo.mode}
        onChange={sudo.setMode}
        options={options}
        disabled={disabled || sudo.access === 'unavailable'}
        className="w-44"
      />
      {sudo.mode === 'password' && (
        <Input
          size="sm"
          type="password"
          autoComplete="off"
          aria-label={t('sudo.passwordField')}
          title={t('sudo.passwordHint')}
          placeholder={t('sudo.passwordField')}
          className="w-40"
          value={sudo.password}
          onChange={(e) => sudo.setPassword(e.target.value)}
        />
      )}
    </div>
  );
}
