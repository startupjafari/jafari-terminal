import { Plus, Trash2 } from 'lucide-react';
import type { OsUser } from '@jafari-terminal/shared-types/team';

import { t, type MessageKey } from '../i18n';
import { isValidPrincipal, osUserProblems } from '../lib/principals';
import { Button } from '../ui/button';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { ChipsInput, type ChipOption } from './chips-input';

/** The columns of a row: the OS user, its principals, the remove button. */
const ROW = 'grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_2.5rem] gap-x-2';

/**
 * «OS user → principals» table of a server: which certificate principals may
 * log in as each OS account. The agent writes one AuthorizedPrincipalsFile per
 * row. `suggestions` are the principals that exist in the space (environments
 * and groups, with their names in words), picked from a list; free text is
 * allowed for principals created later. Under each row, in words, who logs in.
 */
export function PrincipalsEditor({
  value,
  onChange,
  suggestions,
  showErrors,
}: {
  value: readonly OsUser[];
  onChange: (next: OsUser[]) => void;
  suggestions: readonly (string | ChipOption)[];
  /** Show row problems (after the first save attempt). */
  showErrors?: boolean;
}) {
  const hintOf = new Map(
    suggestions.map((o) => (typeof o === 'string' ? [o, o] : [o.value, o.hint ?? o.value])),
  );
  const update = (index: number, patch: Partial<OsUser>) =>
    onChange(value.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {value.length === 0 && (
        <p className="rounded-xl border border-dashed border-border px-4 py-3 text-sm text-pretty text-muted-foreground">
          {t('principals.empty')}
        </p>
      )}
      {value.length > 0 && (
        <div
          aria-hidden
          className={`${ROW} -mb-1.5 text-xs leading-4 font-medium text-muted-foreground`}
        >
          <span>{t('principals.col.user')}</span>
          <span>{t('principals.col.principals')}</span>
        </div>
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
            // The controls on one line (the chips stand inside their field), the
            // problems and «who logs in» under them.
            className={`${ROW} items-start gap-y-1.5`}
          >
            <Input
              value={row.user}
              placeholder={t('principals.userPlaceholder')}
              aria-label={t('principals.user')}
              aria-invalid={userProblem ? true : undefined}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => update(index, { user: e.target.value })}
            />
            <ChipsInput
              values={row.principals}
              onChange={(principals) => update(index, { principals })}
              suggestions={suggestions}
              placeholder={t('principals.addPlaceholder')}
              ariaLabel={t('principals.listFor', { user: rowName })}
              invalid={problems.includes('noPrincipals')}
              validate={(v) => (isValidPrincipal(v) ? undefined : t('principals.problem.invalid'))}
            />
            <IconButton
              label={t('principals.removeRow', { user: rowName })}
              icon={<Trash2 />}
              variant="danger"
              onClick={() => onChange(value.filter((_, i) => i !== index))}
            />
            {userProblem && (
              <p role="alert" className="col-start-1 self-start text-xs leading-4 text-destructive">
                {t(`principals.problem.${userProblem}` as MessageKey)}
              </p>
            )}
            {problems.includes('noPrincipals') ? (
              <p role="alert" className="col-start-2 self-start text-xs leading-4 text-destructive">
                {t('principals.problem.noPrincipals')}
              </p>
            ) : (
              row.principals.length > 0 && (
                <p className="col-start-2 self-start text-xs leading-4 text-muted-foreground">
                  {t('principals.who', {
                    list: row.principals.map((p) => hintOf.get(p) ?? p).join(', '),
                  })}
                </p>
              )
            )}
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
