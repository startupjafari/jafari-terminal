import { useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import type { AclEntry, AclTag, PathPermissions } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { TextInput } from '../../../components/Field';
import { t } from '../../../shared/i18n';
import { Checkbox } from '../../../shared/ui/checkbox';
import { sysadminApi } from './api';
import { Detail, ErrorPanel, Notice, runAction, useRemote, useServer } from './common';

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
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
      <form
        className="flex max-w-2xl items-center gap-2"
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
        <Button type="submit" icon={<Search size={16} />} disabled={!input.trim().startsWith('/')}>
          {t('perms.show')}
        </Button>
      </form>
      {!path ? (
        <Notice>{t('perms.hint')}</Notice>
      ) : data.status === 'error' ? (
        <ErrorPanel error={data.error} onRetry={() => void data.reload()} />
      ) : !data.data ? (
        <p className="text-sm text-muted-foreground">{t('sa.loading')}</p>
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
    </div>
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
    <div className="flex flex-col gap-4">
      <dl className="flex flex-col gap-1">
        <Detail k={t('perms.kind')}>{p.kind}</Detail>
        <Detail k={t('perms.mode')}>
          <span className="font-mono">{`${p.modeText} (${octal(p.mode)})`}</span>
        </Detail>
        <Detail k={t('perms.owner')}>{`${p.owner} (${p.uid}) : ${p.group} (${p.gid})`}</Detail>
      </dl>

      <section aria-label={t('perms.matrix')} className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('perms.matrix')}
        </h3>
        <table className="w-fit text-sm">
          <thead>
            <tr>
              <th />
              {BITS.map((b) => (
                <th key={b} className="px-3 py-1 font-medium text-muted-foreground">
                  {t(`perms.${b}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {WHO.map((w, wi) => (
              <tr key={w}>
                <th className="pr-4 text-left font-medium">{t(`perms.${w}`)}</th>
                {BITS.map((b, bi) => (
                  <td key={b} className="px-3 py-1 text-center">
                    <Checkbox
                      aria-label={`${t(`perms.${w}`)}: ${t(`perms.${b}`)}`}
                      checked={(mode & bit(wi, bi)) !== 0}
                      onCheckedChange={() => toggle(bit(wi, bi))}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-wrap items-center gap-4">
          {SPECIAL.map((s) => (
            <label key={s.key} className="flex items-center gap-2 text-sm">
              <Checkbox checked={(mode & s.mask) !== 0} onCheckedChange={() => toggle(s.mask)} />
              {t(`perms.${s.key}`)}
            </label>
          ))}
          <label className="flex items-center gap-2 text-sm">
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
            <label className="flex items-center gap-2 text-sm">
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
      </section>

      <section aria-label={t('perms.ownership')} className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('perms.ownership')}
        </h3>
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
      </section>

      <AclEditor p={p} onApply={onApply} sessionId={sessionId} sudo={sudo} />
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
    <section aria-label={t('perms.acl')} className="flex flex-col gap-2">
      <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {t('perms.acl')}
      </h3>
      <table className="w-fit text-sm">
        <thead className="text-muted-foreground">
          <tr>
            <th className="px-2 text-left font-medium">{t('perms.aclDefault')}</th>
            <th className="px-2 text-left font-medium">{t('perms.aclTag')}</th>
            <th className="px-2 text-left font-medium">{t('perms.aclWho')}</th>
            {BITS.map((b) => (
              <th key={b} className="px-2 font-medium">
                {t(`perms.${b}`)}
              </th>
            ))}
            <th className="px-2 font-medium">{t('perms.aclEffective')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((e, i) => (
            <tr key={i}>
              <td className="px-2">
                <Checkbox
                  aria-label={t('perms.aclDefault')}
                  checked={e.default}
                  disabled={base(e)}
                  onCheckedChange={(v) => set(i, { default: v === true })}
                />
              </td>
              <td className="px-2">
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
              </td>
              <td className="px-2">
                {e.tag === 'user' || e.tag === 'group' ? (
                  <TextInput
                    className="w-32"
                    aria-label={t('perms.aclWho')}
                    placeholder={e.tag === 'user' ? p.owner : p.group}
                    disabled={base(e)}
                    value={e.qualifier ?? ''}
                    onChange={(ev) => set(i, { qualifier: ev.target.value })}
                  />
                ) : (
                  '—'
                )}
              </td>
              {BITS.map((b) => (
                <td key={b} className="px-2 text-center">
                  <Checkbox
                    aria-label={t(`perms.${b}`)}
                    checked={e[b]}
                    onCheckedChange={(v) => set(i, { [b]: v === true })}
                  />
                </td>
              ))}
              <td className="px-2 font-mono text-xs text-muted-foreground">{e.effective ?? ''}</td>
              <td>
                {!base(e) && (
                  <IconButton
                    label={t('perms.aclRemove')}
                    icon={<Trash2 size={16} />}
                    onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex gap-2">
        <Button
          size="sm"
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
        <Button size="sm" disabled={!changed} onClick={() => setRows(p.acl)}>
          {t('perms.aclReset')}
        </Button>
        <Button
          size="sm"
          variant="primary"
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
      <p className="text-xs text-muted-foreground">{t('perms.aclNote')}</p>
    </section>
  );
}
