import { useEffect, useState } from 'react';
import { Gauge, Timer } from 'lucide-react';
import type { AppInfo } from '@jafari-terminal/shared-types';

import { openAuxWindow } from '../../app/auxWindows';
import { Button } from '../../components/Button';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { t } from '../../shared/i18n';
import { Skeleton } from '../../shared/ui/skeleton';
import { Row, Section } from '../settings/SettingsView';
import { ConnectionCheck } from './ConnectionCheck';
import { ReportSection } from './ReportSection';
import { measureLatency, measureThroughput, type LatencyStats } from './measure';

const MiB = 1 << 20;

/** The «Приложение» group's label/value grid (and its loading skeleton). */
const INFO_GRID =
  'grid grid-cols-[--spacing(35)_minmax(0,1fr)] gap-x-4 gap-y-2 px-4 py-3 text-body';

/**
 * The main window's former Diagnostics section: Diagnostics now open in their
 * own window (Справка → Диагностика…, `windows/DiagnosticsWindow.tsx`);
 * whatever still shows this section opens that window instead.
 */
export function DiagnosticsView() {
  useEffect(() => {
    useUi.getState().setView('terminals');
    openAuxWindow('diagnostics').catch((e) => toast.error(describeError(e)));
  }, []);
  return null;
}

/**
 * Diagnostics: the build and where its data lives, a connection check, the
 * support report. The IPC benchmarks are for developers: dev builds only.
 */
export function DiagnosticsContent({ benchmarks = import.meta.env.DEV }: { benchmarks?: boolean }) {
  const [info, setInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    api.appInfo().then(setInfo, (e) => toast.error(describeError(e)));
  }, []);

  return (
    // Each group is a panel (ADR-0035 §8): the panel inset around, the panel gap between,
    // the window's full width (rows keep the label left and the control right).
    <div
      data-slot="panel-layout"
      className="flex w-full min-w-0 flex-col gap-(--panel-gap) p-(--panel-inset)"
    >
      <Section title="Приложение" subtitle="Сборка, платформа и где лежат данные">
        {info ? (
          <dl className={INFO_GRID}>
            <Item k="Версия" v={`${info.version}${info.debugBuild ? ' (debug)' : ''}`} />
            <Item k="Платформа" v={`${info.os} / ${info.arch}`} />
            <Item k="SQLite" v={`${info.sqliteVersion}, схема v${info.schemaVersion}`} />
            <Item
              k="Графика"
              v={
                info.softwareGl
                  ? 'программный GL: терминалы без WebGL, композитинг выключен'
                  : 'аппаратное ускорение'
              }
            />
            {info.portable && <Item k="Режим" v="Portable (данные рядом с программой)" />}
            <Item k="База данных" v={info.database} mono />
            <Item k="Журналы" v={info.logDir} mono />
          </dl>
        ) : (
          // First load: the same label/value grid, the same number of lines.
          <div role="status" aria-busy="true" className={INFO_GRID}>
            <span className="sr-only">{t('ui.loading')}</span>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="contents">
                <Skeleton className="my-1 h-3 w-3/4 opacity-70" />
                <Skeleton className={`my-1 h-3 ${i % 2 ? 'w-1/2' : 'w-2/3'}`} />
              </div>
            ))}
          </div>
        )}
      </Section>

      <ConnectionCheck />
      <ReportSection />
      {benchmarks && <IpcBenchmarks />}
    </div>
  );
}

/** Round-trip latency and channel throughput of the WebView ↔ core link. */
function IpcBenchmarks() {
  const [latency, setLatency] = useState<LatencyStats | null>(null);
  const [throughput, setThroughput] = useState<Awaited<
    ReturnType<typeof measureThroughput>
  > | null>(null);
  const [running, setRunning] = useState<'latency' | 'throughput' | null>(null);

  async function run<T>(kind: 'latency' | 'throughput', f: () => Promise<T>, set: (v: T) => void) {
    setRunning(kind);
    try {
      set(await f());
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setRunning(null);
    }
  }

  return (
    <>
      <Section
        title="IPC: задержка команды"
        subtitle="Для разработчиков: скорость связи окна с ядром"
      >
        <Row label="200 последовательных вызовов ipc_ping" hint="UI → Core → UI">
          <Button
            icon={<Timer size={16} />}
            busy={running === 'latency'}
            disabled={running !== null}
            onClick={() => run('latency', () => measureLatency(200), setLatency)}
          >
            Замерить
          </Button>
        </Row>
        {latency && (
          <p className="px-4 py-3 font-mono text-mono" data-testid="latency-result" data-selectable>
            среднее {latency.avgMs.toFixed(3)} мс · p50 {latency.p50Ms.toFixed(3)} мс · p95{' '}
            {latency.p95Ms.toFixed(3)} мс · макс {latency.maxMs.toFixed(3)} мс
          </p>
        )}
      </Section>

      <Section
        title="IPC: пропускная способность канала"
        subtitle="Для разработчиков: поток вывода терминала"
      >
        <Row
          label="64 МиБ кадрами по 64 КиБ с подтверждениями"
          hint="Тот же путь и flow control, что у вывода терминала"
        >
          <Button
            icon={<Gauge size={16} />}
            busy={running === 'throughput'}
            disabled={running !== null}
            onClick={() =>
              run('throughput', () => measureThroughput(64 * MiB, 64 * 1024), setThroughput)
            }
          >
            Замерить
          </Button>
        </Row>
        {throughput && (
          <p
            className="px-4 py-3 font-mono text-mono"
            data-testid="throughput-result"
            data-selectable
          >
            {throughput.mibPerSec.toFixed(1)} МиБ/с · {throughput.frames} кадров за{' '}
            {throughput.elapsedMs.toFixed(0)} мс · в полёте максимум{' '}
            {(throughput.peakUnacked / 1024).toFixed(0)} КиБ (порог{' '}
            {(throughput.highWatermark / 1024).toFixed(0)} КиБ) · получено{' '}
            {(throughput.receivedBytes / MiB).toFixed(1)} МиБ
          </p>
        )}
      </Section>
    </>
  );
}

function Item({ k, v, mono = false }: { k: string; v: string; mono?: boolean }) {
  return (
    <>
      <dt className="text-muted-foreground">{k}</dt>
      <dd className={`truncate ${mono ? 'font-mono text-mono' : ''}`} title={v} data-selectable>
        {v}
      </dd>
    </>
  );
}
