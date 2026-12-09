import type { AvailableUpdate, UpdateProgress } from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { api } from '../../ipc/api';
import { ProgressBar } from '../../shared/ui/usage-bar';
import { toast } from '../../stores/toasts';
import { closeUpdateDialog, installUpdate, skipVersion, useUpdates } from './store';

/** «12,4 из 48,0 МБ», or just what came when the size is unknown. */
export function progressText(p: UpdateProgress | null): string {
  if (!p) return 'Подготовка…';
  const mb = (n: number) => (n / 1024 / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  return p.total ? `${mb(p.downloaded)} из ${mb(p.total)} МБ` : `${mb(p.downloaded)} МБ`;
}

function manualReason(u: AvailableUpdate): string | null {
  switch (u.install) {
    case 'manualPortable':
      return 'Portable-версия обновляется вручную: скачайте новый архив и замените файлы рядом с данными.';
    case 'manualUnpackaged':
      return 'Эта копия запущена не из установленного пакета — скачайте установщик со страницы релиза.';
    default:
      return null;
  }
}

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

async function openReleases() {
  try {
    await api.updateOpenReleases();
  } catch {
    toast.error('Не удалось открыть браузер');
  }
}

/**
 * The update offer: what is new, and one way to get it. Installing closes
 * every terminal, SSH session and tunnel properly, then restarts the app;
 * while the download runs the dialog cannot be dismissed.
 */
export function UpdateDialog() {
  const { dialogOpen, update, phase, progress, error, currentVersion } = useUpdates();
  if (!update) return null;
  const busy = phase === 'downloading' || phase === 'installing';
  const manual = manualReason(update);
  const date = formatDate(update.date);

  return (
    <Dialog
      open={dialogOpen}
      title={`Доступна версия ${update.version}`}
      description={
        currentVersion
          ? `Установлена ${currentVersion}${date ? ` · выпущена ${date}` : ''}`
          : (date ?? undefined)
      }
      onClose={closeUpdateDialog}
      width={520}
      footer={
        manual ? (
          <DialogActions
            primary={{ label: 'Открыть страницу загрузки', onClick: () => void openReleases() }}
            cancel={{ label: 'Позже', onClick: closeUpdateDialog }}
          />
        ) : (
          <DialogActions
            primary={{
              label: phase === 'error' ? 'Повторить' : 'Установить и перезапустить',
              onClick: () => void installUpdate(),
              busy,
              disabled: busy,
              // Never by a stray Enter: the dialog may open by itself.
              isDefault: false,
            }}
            cancel={{ label: 'Позже', onClick: closeUpdateDialog }}
            extra={
              <Button
                disabled={busy}
                onClick={() =>
                  void skipVersion(update.version).catch(() =>
                    toast.error('Не удалось сохранить настройку'),
                  )
                }
              >
                Пропустить версию
              </Button>
            }
          />
        )
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {update.notes ? (
          <div
            aria-label="Что нового"
            className="max-h-64 overflow-auto rounded-md border border-border bg-muted/40 p-3 text-caption leading-relaxed whitespace-pre-wrap"
          >
            {update.notes}
          </div>
        ) : (
          <p className="text-muted-foreground">Описание изменений — на странице релиза.</p>
        )}
        {manual ? (
          <p className="text-muted-foreground">{manual}</p>
        ) : busy ? (
          <div className="flex flex-col gap-1.5" aria-live="polite">
            <ProgressBar
              label="Загрузка обновления"
              value={
                phase === 'installing'
                  ? 1
                  : progress?.total
                    ? progress.downloaded / progress.total
                    : null
              }
            />
            <span className="text-caption text-muted-foreground">
              {phase === 'installing'
                ? 'Установка… Приложение перезапустится само.'
                : `Загрузка: ${progressText(progress)}`}
            </span>
          </div>
        ) : (
          <p className="text-muted-foreground">
            Перед установкой Jafari Terminal закроет все терминалы, SSH-сессии и туннели, затем
            перезапустится. Подпись обновления проверяется до установки.
          </p>
        )}
        {phase === 'error' && error && (
          <p role="alert" className="text-caption text-destructive">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
