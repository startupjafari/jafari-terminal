import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import type { AppInfo } from '@jafari-terminal/shared-types';
import { create } from 'zustand';

import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { api } from '../ipc/api';
import { toast } from '../stores/toasts';
import { PRODUCT } from './menuModel';

/** The README's licence status, in one line. */
export const LICENCE_NOTE = 'Лицензия пока не выбрана: все права защищены.';

export const useAbout = create<{ open: boolean }>(() => ({ open: false }));

/** «О программе» (Help menu on Windows/Linux, the palette everywhere). */
export function openAbout() {
  useAbout.setState({ open: true });
}

/** One line for bug reports: `Jafari Terminal 0.1.0 (linux x86_64, debug)`. */
export function versionLine(info: AppInfo): string {
  const extra = [`${info.os} ${info.arch}`, info.debugBuild && 'debug', info.portable && 'portable']
    .filter(Boolean)
    .join(', ');
  return `${info.name} ${info.version} (${extra})`;
}

/**
 * The About window of Windows and Linux (macOS uses its standard About panel
 * from the app menu): name, version, platform and the licence note. Closed
 * with ✕ or Esc, as GNOME's and Windows' About windows are.
 */
export function AboutDialog() {
  const open = useAbout((s) => s.open);
  const [info, setInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    if (!open || info) return;
    api.appInfo().then(setInfo, () => {});
  }, [open, info]);

  const copy = async () => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(versionLine(info));
      toast.success('Сведения о версии скопированы');
    } catch {
      toast.error('Нет доступа к буферу обмена');
    }
  };

  return (
    <Dialog
      open={open}
      title="О программе"
      onClose={() => useAbout.setState({ open: false })}
      width={400}
    >
      <div className="flex flex-col items-center gap-3 text-center">
        <img src="/icon.png" alt="" className="size-16" draggable={false} />
        <div>
          <p className="text-lg font-bold tracking-tight">{PRODUCT}</p>
          <p className="text-xs text-muted-foreground">Infrastructure Management Platform</p>
        </div>
        <p className="text-sm" aria-live="polite">
          {info ? (
            <>
              Версия {info.version}
              <span className="block text-xs text-muted-foreground">
                {info.os} · {info.arch}
                {info.debugBuild && ' · отладочная сборка'}
                {info.portable && ' · Portable Mode'}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">Версия…</span>
          )}
        </p>
        <p className="text-xs text-muted-foreground">{LICENCE_NOTE}</p>
        <Button icon={<Copy size={16} />} disabled={!info} onClick={() => void copy()}>
          Скопировать сведения
        </Button>
      </div>
    </Dialog>
  );
}
