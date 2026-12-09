import { useState, type ReactNode } from 'react';
import { FileLock2, Plus, Search, Trash2 } from 'lucide-react';
import type { AclEntry, AclTag, PathPermissions } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { TextInput } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Checkbox } from '../../../shared/ui/checkbox';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { Panel, PanelSection } from '../../../shared/ui/panel';
import { DetailsSkeleton } from '../../../shared/ui/skeletons';
import { sysadminApi } from './api';
import { Detail, ErrorPanel, Notice, Toolbar, runAction, useRemote, useServer } from './common';

const WHO = ['owner', 'group', 'other'] as const;
const BITS = ['read', 'write', 'execute'] as const;
/** Bit of `who`×`bit` in a mode: owner r = 0o400 … other x = 0o001. */
const bit = (w: number, b: number) => 1 << (8 - w * 3 - b);
const SPECIAL = [
  { key: 'setuid', mask: 0o4000 },
  { key: 'setgid', mask: 0o2000 },
  { key: 'sticky', mask: 0o1000 },
] as const;

/** `0o2775` → `2775`. */
export function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

/** `2775` → 0o2775, or null when it is not 3–4 octal digits. */
export function parseOctal(text: string): number | null {
  return /^[0-7]{3,4}$/.test(text) ? parseInt(text, 8) : null;
}

/** A row of a structured grid (`role="table"`): label cells and value cells on one track. */
function GridRow({ children, header }: { children: ReactNode; header?: boolean }) {
  return (
    <div
      role="row"
      className={cn('contents', header && '[&>*]:text-label [&>*]:text-muted-foreground')}
    >
      {children}
    </div>
  );
}

const cell = 'flex h-(--table-row-height) min-w-0 items-center px-2';

/**
 * Permissions of one path (ТЗ §16): the Read/Write/Execute × Owner/Group/
 * Others matrix with the special bits and the octal form, owner and group,
 * and the POSIX ACL editor (getfacl/setfacl).
 */
export function PermissionsView({
  sessionId,
  initialPath = '',
}: {
  sessionId: string;
  initialPath?: string;
}) {
  const { caps, sudo, sudoKey } = useServer(sessionId);
  const [input, setInput] = useState(initialPath);
  const [path, setPath] = useState(initialPath);
  const data = useRemote(caps && path ? `${sessionId}|${path}|${sudoKey}` : null, () =>
    sysadminApi.perms(sessionId, path, sudo),
  );
  return (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('users.tab.perms')} bordered={false}>
          <form
            className="flex w-full max-w-2xl items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (input.trim() === path) void data.reload();
              else setPath(input.trim());
            }}
          >
            <TextInput
              aria-label={t('perms.path')}
              placeholder="/srv/www"
              className="font-mono"
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <Button
              type="submit"
              icon={<Search size={16} />}
              disabled={!input.trim().startsWith('/')}
            >
              {t('perms.show')}
            </Button>
          </form>
        </Toolbar>
      }
      padded={!!data.data && data.status !== 'error'}
      scroll
    >
      {!path ? (
        <EmptyState icon={<FileLock2 />} title={t('perms.path')} description={t('perms.hint')} />
      ) : data.status === 'error' ? (
        <ErrorPanel error={data.error} onRetry={() => void data.reload()} />
      ) : !data.data ? (
        <DetailsSkeleton rows={6} />
      ) : (
        <Editor
          key={`${data.data.path}|${data.data.mode}|${data.data.owner}|${data.data.group}|${data.data.acl.length}`}
          p={data.data}
          onApply={async (run, done) => {
            const r = await runAction(run, done);
            if (r !== null) void data.reload();
          }}
          sessionId={sessionId}
          sudo={sudo}
        />
      )}
    </Panel>
  );
}

type Apply = (run: (confirmed: boolean) => Promise<void>, done: string) => Promise<void>;

function Editor({
  p,
  onApply,
  sessionId,
  sudo,
}: {
  p: PathPermissions;
  onApply: Apply;
  sessionId: string;
  sudo: ReturnType<typeof useServer>['sudo'];
}) {
  const [mode, setMode] = useState(p.mode & 0o7777);
  const [text, setText] = useState(octal(p.mode));
  const [recursive, setRecursive] = useState(false);
  const [owner, setOwner] = useState(p.owner);
  const [group, setGroup] = useState(p.group);
  const toggle = (mask: number) => {
    const next = mode ^ mask;
    setMode(next);
    setText(octal(next));
  };
  return (
    // Two columns in a wide window (mode | ownership), the ACL table under them.
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <dl className="flex flex-col gap-1 xl:col-span-2">
        <Detail k={t('perms.kind')}>{p.kind}</Detail>
        <Detail k={t('perms.mode')}>
          <span className="font-mono">{`${p.modeText} (${octal(p.mode)})`}</span>
        </Detail>
        <Detail k={t('perms.owner')}>{`${p.owner} (${p.uid}) : ${p.group} (${p.gid})`}</Detail>
      </dl>

      <PanelSection title={t('perms.matrix')}>
        <div
          role="table"
          aria-label={t('perms.matrix')}
          className="grid w-fit grid-cols-[minmax(7rem,auto)_repeat(3,minmax(6rem,auto))] rounded-lg border border-border text-body"
        >
          <GridRow header>
            <span role="columnheader" className={cell}>
              <span className="sr-only">{t('perms.owner')}</span>
            </span>
            {BITS.map((b) => (
              <span key={b} role="columnheader" className={cn(cell, 'justify-center')}>
                {t(`perms.${b}`)}
              </span>
            ))}
          </GridRow>
          {WHO.map((w, wi) => (
            <GridRow key={w}>
              <span role="rowheader" className={cn(cell, 'border-t border-border font-medium')}>
                {t(`perms.${w}`)}
              </span>
              {BITS.map((b, bi) => (
                <span
                  key={b}
                  role="cell"
                  className={cn(cell, 'justify-center border-t border-border')}
                >
                  <Checkbox
                    aria-label={`${t(`perms.${w}`)}: ${t(`perms.${b}`)}`}
                    checked={(mode & bit(wi, bi)) !== 0}
                    onCheckedChange={() => toggle(bit(wi, bi))}
                  />
                </span>
              ))}
            </GridRow>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {SPECIAL.map((s) => (
            <label key={s.key} className="flex items-center gap-2 text-body">
              <Checkbox checked={(mode & s.mask) !== 0} onCheckedChange={() => toggle(s.mask)} />
              {t(`perms.${s.key}`)}
            </label>
          ))}
          <label className="flex items-center gap-2 text-body">
            {t('perms.octal')}
            <TextInput
              className="w-24 font-mono"
              value={text}
              aria-label={t('perms.octal')}
              onChange={(e) => {
                setText(e.target.value);
                const v = parseOctal(e.target.value);
                if (v !== null) setMode(v);
              }}
            />
          </label>
          {p.isDir && (
            <label className="flex items-center gap-2 text-body">
              <Checkbox checked={recursive} onCheckedChange={(v) => setRecursive(v === true)} />
              {t('perms.recursive')}
            </label>
          )}
          <Button
            variant="primary"
            disabled={mode === (p.mode & 0o7777) || parseOctal(text) === null}
            onClick={() =>
              void onApply(
                (c) =>
                  sysadminApi.permsChange(
                    sessionId,
                    { op: 'chmod', path: p.path, mode, recursive },
                    sudo,
                    c,
                  ),
                t('perms.applied'),
              )
            }
          >
            {t('perms.applyMode')}
          </Button>
        </div>
        {recursive && (
          <Notice tone="warn">{t('ui3.security.perms.recursiveWarn', { path: p.path })}</Notice>
        )}
        {(mode & 0o6000) !== 0 && (mode & 0o6000) !== (p.mode & 0o6000) && (
          <Notice tone="warn">{t('ui3.security.perms.setidWarn')}</Notice>
        )}
        {(mode & 0o002) !== 0 && (p.mode & 0o002) === 0 && (
          <Notice tone="warn">{t('ui3.security.perms.worldWritableWarn')}</Notice>
        )}
      </PanelSection>

      <PanelSection title={t('perms.ownership')}>
        <div className="flex flex-wrap items-center gap-2">
          <TextInput
            className="w-40"
            aria-label={t('perms.owner')}
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
          />
          <span>:</span>
          <TextInput
            className="w-40"
            aria-label={t('perms.groupName')}
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          />
          <Button
            disabled={(owner === p.owner && group === p.group) || !owner || !group}
            onClick={() =>
              void onApply(
                (c) =>
                  sysadminApi.permsChange(
                    sessionId,
                    {
                      op: 'chown',
                      path: p.path,
                      owner: owner !== p.owner ? owner : null,
                      group: group !== p.group ? group : null,
                      recursive,
                    },
                    sudo,
                    c,
                  ),
                t('perms.applied'),
              )
            }
          >
            {t('perms.applyOwner')}
          </Button>
        </div>
      </PanelSection>

      <div className="min-w-0 xl:col-span-2">
        <AclEditor p={p} onApply={onApply} sessionId={sessionId} sudo={sudo} />
      </div>
    </div>
  );
}

const TAGS: AclTag[] = ['user', 'group', 'mask', 'other'];

function AclEditor({
  p,
  onApply,
  sessionId,
  sudo,
}: {
  p: PathPermissions;
  onApply: Apply;
  sessionId: string;
  sudo: ReturnType<typeof useServer>['sudo'];
}) {
  const [rows, setRows] = useState<AclEntry[]>(p.acl);
  const set = (i: number, patch: Partial<AclEntry>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const base = (e: AclEntry) => !e.default && e.qualifier === null && e.tag !== 'mask';
  if (!p.aclTools) {
    return <Notice>{t('perms.noAcl')}</Notice>;
  }
  const changed = JSON.stringify(rows) !== JSON.stringify(p.acl);
  return (
    <PanelSection title={t('perms.acl')}>
      {/* Controls inside the table rows are row-sized. */}
      <ControlSizeProvider size="sm">
        <div
          role="table"
          aria-label={t('perms.acl')}
          className="grid w-fit grid-cols-[repeat(3,auto)_repeat(3,minmax(5rem,auto))_auto_auto] rounded-lg border border-border text-body"
        >
          <GridRow header>
            <span role="columnheader" className={cell}>
              {t('perms.aclDefault')}
            </span>
            <span role="columnheader" className={cell}>
              {t('perms.aclTag')}
            </span>
            <span role="columnheader" className={cell}>
              {t('perms.aclWho')}
            </span>
            {BITS.map((b) => (
              <span key={b} role="columnheader" className={cn(cell, 'justify-center')}>
                {t(`perms.${b}`)}
              </span>
            ))}
            <span role="columnheader" className={cell}>
              {t('perms.aclEffective')}
            </span>
            <span role="columnheader" className={cell}>
              <span className="sr-only">{t('perms.aclRemove')}</span>
            </span>
          </GridRow>
          {rows.map((e, i) => {
            const c = cn(cell, 'border-t border-border');
            return (
              <GridRow key={i}>
                <span role="cell" className={c}>
                  <Checkbox
                    aria-label={t('perms.aclDefault')}
                    checked={e.default}
                    disabled={base(e)}
                    onCheckedChange={(v) => set(i, { default: v === true })}
                  />
                </span>
                <span role="cell" className={c}>
                  {base(e) ? (
                    t(`perms.tag.${e.tag}`)
                  ) : (
                    <Choice
                      size="sm"
                      label={t('perms.aclTag')}
                      value={e.tag}
                      onChange={(v) =>
                        set(i, {
                          tag: v,
                          qualifier: v === 'mask' || v === 'other' ? null : (e.qualifier ?? ''),
                        })
                      }
                      options={TAGS.map((tag) => ({ value: tag, label: t(`perms.tag.${tag}`) }))}
                    />
                  )}
                </span>
                <span role="cell" className={c}>
                  {e.tag === 'user' || e.tag === 'group' ? (
                    <Input
                      className="w-32"
                      aria-label={t('perms.aclWho')}
                      placeholder={e.tag === 'user' ? p.owner : p.group}
                      disabled={base(e)}
                      value={e.qualifier ?? ''}
                      onChange={(ev) => set(i, { qualifier: ev.target.value })}
                    />
                  ) : (
                    <span className="text-subtle-foreground">—</span>
                  )}
                </span>
                {BITS.map((b) => (
                  <span key={b} role="cell" className={cn(c, 'justify-center')}>
                    <Checkbox
                      aria-label={t(`perms.${b}`)}
                      checked={e[b]}
                      onCheckedChange={(v) => set(i, { [b]: v === true })}
                    />
                  </span>
                ))}
                <span role="cell" className={cn(c, 'font-mono text-mono text-muted-foreground')}>
                  {e.effective ?? '—'}
                </span>
                <span role="cell" className={c}>
                  {!base(e) && (
                    <IconButton
                      label={t('perms.aclRemove')}
                      icon={<Trash2 />}
                      onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                    />
                  )}
                </span>
              </GridRow>
            );
          })}
        </div>
      </ControlSizeProvider>
      <div className="flex gap-2">
        <Button
          icon={<Plus size={16} />}
          onClick={() =>
            setRows((rs) => [
              ...rs,
              // A new named entry: '' (not null) until a name is typed, so it never
              // passes for the owner's base entry.
              {
                default: false,
                tag: 'user',
                qualifier: '',
                read: true,
                write: false,
                execute: false,
                effective: null,
              },
            ])
          }
        >
          {t('perms.aclAdd')}
        </Button>
        <Button disabled={!changed} onClick={() => setRows(p.acl)}>
          {t('perms.aclReset')}
        </Button>
        {/* Secondary: the panel's one primary action is «apply mode» above. */}
        <Button
          disabled={
            !changed ||
            rows.some((r) => (r.tag === 'user' || r.tag === 'group') && !base(r) && !r.qualifier)
          }
          onClick={() =>
            void onApply(
              (c) =>
                sysadminApi.permsChange(
                  sessionId,
                  { op: 'acl', path: p.path, entries: rows },
                  sudo,
                  c,
                ),
              t('perms.applied'),
            )
          }
        >
          {t('perms.aclApply')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">{t('perms.aclNote')}</p>
    </PanelSection>
  );
}
