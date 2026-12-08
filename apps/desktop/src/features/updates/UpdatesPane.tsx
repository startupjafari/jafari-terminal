import { useEffect } from 'react';
import type { Settings } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { useAppVersion } from '../../app/version';
import type { SettingsPatch } from '../../stores/settings';
import { Row, Section } from '../settings/SettingsView';
import { Toggle } from '../settings/controls';
import { checkForUpdates, openUpdateDialog, useUpdates } from './store';

/** What the last check found, in one line. */
function statusLine(
  phase: ReturnType<typeof useUpdates.getState>['phase'],
  version: string | undefined,
  error: string | null,
  checkedAt: number | null,
): string {
  const when = checkedAt
    ? ` · проверено в ${new Date(checkedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
    : '';
  switch (phase) {
    case 'checking':
      return 'Проверка…';
    case 'upToDate':
      return `Установлена последняя версия${when}`;
    case 'available':
      return `Доступна версия ${version ?? ''}${when}`;
    case 'downloading':
      return 'Загрузка обновления…';
    case 'installing':
      return 'Установка обновления…';
    case 'error':
      return error ?? 'Не удалось проверить обновления';
    default:
      return 'Ещё не проверялось в этом сеансе';
  }
}

/**
 * Настройки → Обновления (ADR-0036): the automatic check and a manual one.
 * The offer itself (notes, install) is the same dialog as in the main window.
 */
export function UpdatesPane({
  settings,
  onChange,
}: {
  settings: Settings;
  onChange: (patch: SettingsPatch) => Promise<boolean>;
}) {
  const version = useAppVersion();
  const { phase, update, error, checkedAt } = useUpdates();
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const updates = settings.updates;

  // Opening the pane shows a fresh answer.
  useEffect(() => {
    if (useUpdates.getState().phase === 'idle') void checkForUpdates();
  }, []);

  return (
    <>
      <Section title="Версия" subtitle="Новые версии выходят на странице релизов Jafari Terminal">
        <Row
          id="updatesCheck"
          label={version ? `Jafari Terminal ${version}` : 'Jafari Terminal'}
          hint={
            <span role="status" className={phase === 'error' ? 'text-destructive' : undefined}>
              {statusLine(phase, update?.version, error, checkedAt)}
            </span>
          }
        >
          {phase === 'available' && update ? (
            <Button variant="primary" onClick={openUpdateDialog}>
              Подробнее и установка…
            </Button>
          ) : null}
          <Button
            busy={phase === 'checking'}
            disabled={busy}
            onClick={() => void checkForUpdates()}
          >
            Проверить сейчас
          </Button>
        </Row>
      </Section>
      <Section
        title="Автоматическая проверка"
        subtitle="Устанавливается только после вашего согласия"
      >
        <Toggle
          id="updatesAuto"
          label="Проверять обновления автоматически"
          hint="При запуске и раз в сутки. Скачивается и ставится только по кнопке «Установить»"
          checked={updates.checkAutomatically}
          onChange={(checkAutomatically) => void onChange({ updates: { checkAutomatically } })}
        />
        {updates.skippedVersion && (
          <Row
            id="updatesSkipped"
            label={`Пропущена версия ${updates.skippedVersion}`}
            hint="Автоматическая проверка о ней не напоминает; «Проверить сейчас» покажет её снова"
          >
            <Button onClick={() => void onChange({ updates: { skippedVersion: '' } })}>
              Напоминать снова
            </Button>
          </Row>
        )}
      </Section>
    </>
  );
}
