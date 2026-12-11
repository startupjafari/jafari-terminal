import { useEffect, useState } from 'react';
import { FolderOpen, LayoutGrid, Save, Trash2 } from 'lucide-react';
import type { Workspace } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { SHORTCUT_LABELS } from '../../app/shortcuts';
import { Dialog, DialogActions } from '../../components/Dialog';
import { Field, TextInput } from '../../components/Field';
import { MenuButton, type MenuEntry } from '../../components/Menu';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { useLayout } from '../../stores/layout';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { withoutTeamPanes } from '../team/workspace';
import { toWorkspaceLayout } from './layout';
import { Checkbox } from '../../shared/ui/checkbox';

export function WorkspaceMenu() {
  const [list, setList] = useState<Workspace[]>([]);
  const [saving, setSaving] = useState(false);

  const refresh = () => api.workspacesList().then(setList, (e) => toast.error(describeError(e)));
  useEffect(() => {
    void refresh();
  }, []);
  // The save-workspace shortcut (any view) opens the save dialog.
  useEffect(
    () =>
      useUi.subscribe((s, prev) => {
        if (s.saveWorkspaceRequest !== prev.saveWorkspaceRequest) setSaving(true);
      }),
    [],
  );

  const items = (): MenuEntry[] => [
    {
      label: 'Сохранить как workspace…',
      hint: SHORTCUT_LABELS.saveWorkspace,
      icon: <Save size={16} />,
      disabled: useLayout.getState().layout.tabs.length === 0,
      onSelect: () => setSaving(true),
    },
    ...(list.length ? ['separator' as const, { heading: 'Открыть (вкладки добавятся)' }] : []),
    ...list.map((w) => ({
      label: w.name,
      hint: w.autoConnect ? 'автоподключение' : `${w.layout.tabs.length} вкл.`,
      icon: <FolderOpen size={16} />,
      onSelect: async () => {
        try {
          const ws = await api.workspaceOpen(w.id);
          await useLayout.getState().openWorkspace(ws);
          void refresh();
        } catch (e) {
          toast.error(describeError(e));
        }
      },
    })),
    ...(list.length ? ['separator' as const] : []),
    ...list.map((w) => ({
      label: `Удалить «${w.name}»`,
      icon: <Trash2 size={16} />,
      danger: true,
      onSelect: () => void remove(w),
    })),
  ];

  async function remove(w: Workspace) {
    try {
      const yes = await confirmDestructive({
        title: `Удалить workspace «${w.name}»?`,
        message: 'Сохранённая раскладка будет удалена. Открытые вкладки не закрываются.',
        action: 'Удалить',
      });
      if (!yes) return;
      await api.workspaceDelete(w.id);
      toast.success(`Workspace «${w.name}» удалён`);
      void refresh();
    } catch (e) {
      toast.error(describeError(e));
    }
  }

  return (
    <>
      <MenuButton
        label="Workspaces"
        items={items}
        align="right"
        className="flex h-7 items-center gap-2 rounded-md px-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-expanded:bg-accent"
      >
        <LayoutGrid className="size-(--icon)" aria-hidden /> Workspace
      </MenuButton>
      <SaveWorkspaceDialog
        open={saving}
        onClose={() => setSaving(false)}
        onSaved={() => {
          setSaving(false);
          void refresh();
        }}
      />
    </>
  );
}

function SaveWorkspaceDialog({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  return (
    <Dialog open={open} title="Сохранить workspace" onClose={onClose} width={460}>
      {open && <SaveForm onCancel={onClose} onSaved={onSaved} />}
    </Dialog>
  );
}

function SaveForm({ onCancel, onSaved }: { onCancel: () => void; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [autoConnect, setAutoConnect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const layout = useLayout((s) => s.layout);
  const ssh = Object.values(layout.panes).filter((p) => p.spec.type === 'ssh').length;

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const ws = await api.workspaceSave(
            name,
            toWorkspaceLayout(withoutTeamPanes(layout)),
            autoConnect,
          );
          toast.success(`Workspace «${ws.name}» сохранён`);
          onSaved();
        } catch (err) {
          setError(describeError(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="text-xs text-muted-foreground">
        Сохраняются вкладки ({layout.tabs.length}), расположение панелей и что в них запущено.
        Пароли и содержимое терминалов не сохраняются. Workspace с тем же именем будет перезаписан.
      </p>
      <Field label="Название" error={error}>
        {(id) => (
          <TextInput
            id={id}
            value={name}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      {/* The box centres on the first line; the hint sits under the text. */}
      <label className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 text-sm">
        <Checkbox checked={autoConnect} onCheckedChange={(c) => setAutoConnect(c === true)} />
        <span>Подключать SSH-панели сразу при открытии</span>
        <span className="col-start-2 text-xs text-muted-foreground/70">
          {ssh ? `SSH-панелей: ${ssh}. ` : ''}Без галочки они ждут нажатия «Подключить».
        </span>
      </label>
      <DialogActions
        primary={{ label: 'Сохранить', submit: true, busy, disabled: !name.trim() }}
        cancel={onCancel}
      />
    </form>
  );
}
