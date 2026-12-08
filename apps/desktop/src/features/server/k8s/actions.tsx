import { useState } from 'react';
import { create } from 'zustand';
import type { K8sObjectRef, K8sPortForwardRequest, K8sTarget } from '@jafari-terminal/shared-types';

import { Dialog, DialogActions } from '../../../components/Dialog';
import { t } from '../../../shared/i18n';
import { Input } from '../../../shared/ui/input';
import { toast } from '../../../stores/toasts';
import { runConfirmed } from '../ConfirmOperation';
import { k8sApi } from './api';
import { openContainerShell, openPortForward } from './exec';
import { problemLine } from './format';

export const MAX_REPLICAS = 1000;

/**
 * The section's actions (ТЗ §19, §26): each goes through the engine, which
 * holds it back for confirmation with the exact kubectl line and the
 * server's environment (`runConfirmed`), runs it and journals it. Each
 * resolves true when it ran, false when the user declined or it failed (a
 * toast says why).
 */
export interface K8sActions {
  scale: (obj: K8sObjectRef, replicas: number) => Promise<boolean>;
  restart: (obj: K8sObjectRef) => Promise<boolean>;
  undo: (obj: K8sObjectRef, revision: number | null) => Promise<boolean>;
  remove: (obj: K8sObjectRef) => Promise<boolean>;
  shell: (namespace: string, pod: string, container: string | null) => Promise<void>;
  portForward: (request: K8sPortForwardRequest) => Promise<void>;
  /** The edited manifest replaces the object. */
  replace: (obj: K8sObjectRef, yaml: string) => Promise<boolean>;
}

async function confirmedRun(
  run: (confirmed: boolean) => Promise<unknown>,
  done: string,
): Promise<boolean> {
  try {
    const r = await runConfirmed(async (confirmed) => {
      await run(confirmed);
      return true;
    });
    if (r === null) return false;
    toast.success(done);
    return true;
  } catch (e) {
    toast.error(problemLine(e));
    return false;
  }
}

export function k8sActions(sessionId: string, target: K8sTarget): K8sActions {
  return {
    scale: (obj, replicas) =>
      confirmedRun(
        (c) => k8sApi.scale(sessionId, target, obj, replicas, c),
        t('k8s.done.scaled', { name: obj.name, n: replicas }),
      ),
    restart: (obj) =>
      confirmedRun(
        (c) => k8sApi.restart(sessionId, target, obj, c),
        t('k8s.done.restarted', { name: obj.name }),
      ),
    undo: (obj, revision) =>
      confirmedRun(
        (c) => k8sApi.undo(sessionId, target, obj, revision, c),
        t('k8s.done.rolledBack', { name: obj.name }),
      ),
    remove: (obj) =>
      confirmedRun(
        (c) => k8sApi.remove(sessionId, target, obj, c),
        t('k8s.done.deleted', { name: obj.name }),
      ),
    shell: async (namespace, pod, container) => {
      try {
        await openContainerShell(sessionId, target, { namespace, pod, container });
      } catch (e) {
        toast.error(problemLine(e));
      }
    },
    portForward: async (request) => {
      try {
        if (await openPortForward(sessionId, target, request)) {
          toast.success(t('k8s.pf.started', { port: request.localPort }));
        }
      } catch (e) {
        toast.error(problemLine(e));
      }
    },
    replace: (obj, yaml) =>
      confirmedRun(
        (c) => k8sApi.replace(sessionId, target, obj, yaml, c),
        t('k8s.done.applied', { name: obj.name }),
      ),
  };
}

// ---- the scale dialog ----------------------------------------------------------

interface ScaleRequest {
  obj: K8sObjectRef;
  current: number;
  resolve: (replicas: number | null) => void;
}

const useScaleAsk = create<{ pending: ScaleRequest | null }>(() => ({ pending: null }));

/** Asks for a replica count; null when cancelled. */
export function askReplicas(obj: K8sObjectRef, current: number): Promise<number | null> {
  return new Promise((resolve) => {
    useScaleAsk.getState().pending?.resolve(null);
    useScaleAsk.setState({ pending: { obj, current, resolve } });
  });
}

export function ScaleDialogHost() {
  const pending = useScaleAsk((s) => s.pending);
  if (!pending) return null;
  return <ScaleDialog key={`${pending.obj.namespace}/${pending.obj.name}`} req={pending} />;
}

function ScaleDialog({ req }: { req: ScaleRequest }) {
  const [value, setValue] = useState(String(req.current));
  const n = Number(value);
  const valid = /^\d+$/.test(value.trim()) && n >= 0 && n <= MAX_REPLICAS;
  const answer = (v: number | null) => {
    useScaleAsk.setState({ pending: null });
    req.resolve(v);
  };
  return (
    <Dialog
      open
      title={t('k8s.scale.title', { name: req.obj.name })}
      description={t('k8s.scale.hint', { n: req.current })}
      onClose={() => answer(null)}
      footer={
        <DialogActions
          primary={{
            label: t('k8s.scale.apply'),
            disabled: !valid || n === req.current,
            submit: true,
            form: 'k8s-scale',
          }}
          cancel={{ label: t('confirm.cancel'), onClick: () => answer(null) }}
        />
      }
    >
      <form
        id="k8s-scale"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && n !== req.current) answer(n);
        }}
      >
        <label className="flex flex-col gap-1 text-body">
          <span className="text-muted-foreground">{t('k8s.scale.replicas')}</span>
          <Input
            data-autofocus
            inputMode="numeric"
            value={value}
            aria-invalid={!valid}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
      </form>
    </Dialog>
  );
}

// ---- the port-forward dialog -----------------------------------------------------

interface ForwardRequest {
  base: Omit<K8sPortForwardRequest, 'localPort' | 'remotePort'>;
  /** Ports the object exposes (a service's or a pod's), to pick from. */
  ports: number[];
  resolve: (r: K8sPortForwardRequest | null) => void;
}

const useForwardAsk = create<{ pending: ForwardRequest | null }>(() => ({ pending: null }));

/** Asks for the ports of a port-forward; null when cancelled. */
export function askPortForward(
  base: ForwardRequest['base'],
  ports: number[],
): Promise<K8sPortForwardRequest | null> {
  return new Promise((resolve) => {
    useForwardAsk.getState().pending?.resolve(null);
    useForwardAsk.setState({ pending: { base, ports, resolve } });
  });
}

/** A local port for a remote one: the same when unprivileged, else 8000+. */
export function suggestLocalPort(remote: number): number {
  return remote >= 1024 ? remote : 8000 + remote;
}

export function PortForwardDialogHost() {
  const pending = useForwardAsk((s) => s.pending);
  if (!pending) return null;
  return <PortForwardDialog key={`${pending.base.namespace}/${pending.base.name}`} req={pending} />;
}

const portOk = (v: string, min: number) => /^\d+$/.test(v.trim()) && +v >= min && +v <= 65535;

function PortForwardDialog({ req }: { req: ForwardRequest }) {
  const first = req.ports[0] ?? 80;
  const [remote, setRemote] = useState(String(first));
  const [local, setLocal] = useState(String(suggestLocalPort(first)));
  const valid = portOk(remote, 1) && portOk(local, 1024);
  const answer = (v: K8sPortForwardRequest | null) => {
    useForwardAsk.setState({ pending: null });
    req.resolve(v);
  };
  const submit = () => {
    if (valid) answer({ ...req.base, remotePort: Number(remote), localPort: Number(local) });
  };
  return (
    <Dialog
      open
      title={t('k8s.pf.title', { name: req.base.name })}
      description={t('k8s.pf.hint')}
      onClose={() => answer(null)}
      footer={
        <DialogActions
          primary={{ label: t('k8s.pf.start'), disabled: !valid, submit: true, form: 'k8s-pf' }}
          cancel={{ label: t('confirm.cancel'), onClick: () => answer(null) }}
        />
      }
    >
      <form
        id="k8s-pf"
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="flex flex-col gap-1 text-body">
          <span className="text-muted-foreground">{t('k8s.pf.remote')}</span>
          <Input
            data-autofocus
            inputMode="numeric"
            value={remote}
            aria-invalid={!portOk(remote, 1)}
            onChange={(e) => {
              setRemote(e.target.value);
              if (portOk(e.target.value, 1)) setLocal(String(suggestLocalPort(+e.target.value)));
            }}
          />
          {req.ports.length > 1 && (
            <span className="text-caption text-muted-foreground">
              {t('k8s.pf.ports', { ports: req.ports.join(', ') })}
            </span>
          )}
        </label>
        <label className="flex flex-col gap-1 text-body">
          <span className="text-muted-foreground">{t('k8s.pf.local')}</span>
          <Input
            inputMode="numeric"
            value={local}
            aria-invalid={!portOk(local, 1024)}
            onChange={(e) => setLocal(e.target.value)}
          />
        </label>
      </form>
    </Dialog>
  );
}
