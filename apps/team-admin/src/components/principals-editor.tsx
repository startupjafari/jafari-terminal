import { Plus, Trash2 } from 'lucide-react';
import type { OsUser } from '@jafari-terminal/shared-types/team';

import { t, type MessageKey } from '../i18n';
import { isValidPrincipal, osUserProblems } from '../lib/principals';
import { Button } from '../ui/button';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { ChipsInput } from './chips-input';

/**
 * «OS user → principals» table of a server: which certificate principals may
 * log in as each OS account. The agent writes one AuthorizedPrincipalsFile per
 * row. `suggestions` are the principals that exist in the space (environments
 * and groups); free text is allowed for principals created later.
 */
export function PrincipalsEditor({
  value,
  onChange,
  suggestions,
  showErrors,
}: {
  value: readonly OsUser[];
  onChange: (next: OsUser[]) => void;
  suggestions: readonly string[];
  /** Show row problems (after the first save attempt). */
  showErrors?: boolean;
}) {
  const update = (index: number, patch: Partial<OsUser>) =>
    onChange(value.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <div className="flex flex-col gap-2">
      {value.length === 0 && (
        <p className="rounded-lg border border-dashed border-border px-3 py-2 text-caption text-muted-foreground">
          {t('principals.empty')}
        </p>
      )}
      {value.map((row, index) => {
        const problems = showErrors ? osUserProblems(value, index) : [];
        const userProblem = problems.find((p) => p !== 'noPrincipals');
        const rowName = row.user.trim() || t('principals.rowUnnamed', { n: index + 1 });
        return (
          <div
            key={index}
            role="group"
            aria-label={t('principals.row', { user: rowName })}
            className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] items-start gap-2 rounded-lg border border-border p-2"
          >
            <div className="flex flex-col gap-1">
              <Input
                value={row.user}
                placeholder="deploy"
                aria-label={t('principals.user')}
                aria-invalid={userProblem ? true : undefined}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                onChange={(e) => update(index, { user: e.target.value })}
              />
              {userProblem && (
                <p role="alert" className="text-caption text-destructive">
                  {t(`principals.problem.${userProblem}` as MessageKey)}
                </p>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <ChipsInput
                values={row.principals}
                onChange={(principals) => update(index, { principals })}
                suggestions={suggestions}
                placeholder={t('principals.addPlaceholder')}
                ariaLabel={t('principals.listFor', { user: rowName })}
                invalid={problems.includes('noPrincipals')}
                validate={(v) =>
                  isValidPrincipal(v) ? undefined : t('principals.problem.invalid')
                }
              />
              {problems.includes('noPrincipals') && (
                <p role="alert" className="text-caption text-destructive">
                  {t('principals.problem.noPrincipals')}
                </p>
              )}
            </div>
            <IconButton
              label={t('principals.removeRow', { user: rowName })}
              icon={<Trash2 />}
              onClick={() => onChange(value.filter((_, i) => i !== index))}
            />
          </div>
        );
      })}
      <div>
        <Button
          type="button"
          variant="outline"
          onClick={() => onChange([...value, { user: '', principals: [] }])}
        >
          <Plus aria-hidden />
          {t('principals.addRow')}
        </Button>
      </div>
    </div>
  );
}
