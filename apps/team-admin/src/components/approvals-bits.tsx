import type { ReactNode } from 'react';
import { Crosshair } from 'lucide-react';
import type { PendingChange } from '@jafari-terminal/shared-types/team';

import { t } from '../i18n';
import { changeDiff, type DiffContext } from '../lib/change-diff';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import { Field } from './field';
import { Notice } from '../ui/notice';

/*
 * Pieces shared by the approval screens (access requests, pending changes,
 * break-glass): the «one record from a notification» strip, the decision
 * comment, a row action that folds into an icon on a narrow page, and the
 * before / after view of a proposed change.
 */

/**
 * The content column of an approval screen as a named container: row actions
 * (`RowAction`) show their text only when the column is at least 64 rem wide.
 * Takes the place of the page's children, with the page's own gap and fill.
 */
export function ApprovalsColumn({
  children,
  className,
}: {
  children: ReactNode;
  /** E.g. a column sized by its content while the columns stand one above the other. */
  className?: string;
}) {
  return (
    // The page's free height, no more (as the page column itself): a `fill` table in
    // the last section scrolls inside its card.
    <div
      className={cn(
        '@container/approvals flex min-h-0 min-w-0 flex-[1_1_0]! flex-col gap-(--page-gap) *:shrink-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A button of a table row: icon and text on a wide page, the icon alone (with
 * the same accessible name and a tooltip) when the page column is narrower
 * than 64 rem — so a table with two actions still fits a 1024 px window.
 * Must stand inside `ApprovalsColumn`.
 */
export function RowAction({
  label,
  icon,
  variant = 'outline',
  onClick,
}: {
  label: string;
  icon: ReactNode;
  variant?: 'default' | 'outline';
  onClick: () => void;
}) {
  return (
    <Button
      variant={variant}
      aria-label={label}
      title={label}
      className="@max-5xl/approvals:w-8 @max-5xl/approvals:px-0"
      onClick={onClick}
    >
      {icon}
      <span className="@max-5xl/approvals:hidden">{label}</span>
    </Button>
  );
}

/** «Showing one record from a notification» with the way back to the whole list. */
export function FocusNotice({
  text,
  showAllLabel,
  onShowAll,
}: {
  text: string;
  showAllLabel: string;
  onShowAll: () => void;
}) {
  return (
    <Notice
      icon={<Crosshair />}
      action={
        <Button variant="link" className="h-auto p-0" onClick={onShowAll}>
          {showAllLabel}
        </Button>
      }
    >
      {text}
    </Notice>
  );
}

export const COMMENT_MAX = 500;

/** The optional comment of a decision: at most `COMMENT_MAX` characters. */
export function CommentField({
  value,
  onChange,
  label,
  hint,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  hint?: string;
}) {
  return (
    <Field
      label={label}
      hint={hint}
      error={value.length > COMMENT_MAX ? t('access.comment.long', { n: COMMENT_MAX }) : undefined}
    >
      {({ id, describedBy, invalid }) => (
        <Textarea
          id={id}
          rows={3}
          value={value}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}

const DIFF_HEAD = 'h-10 px-4 text-left text-xs font-medium text-muted-foreground';
const DIFF_CELL = 'px-4 py-2.5 align-top break-words';

/**
 * What a pending change changes, field by field, as two equal halves:
 * «before» on the left, «proposed» on the right, the field names in a narrow
 * first column. The before half is the server's snapshot of the target when
 * the change was proposed (`PendingChange.before`); without one (an older
 * server) it is what the console can read today, and for a creation there is
 * no such half — the proposed values take the whole width.
 */
export function ChangeDiffView({
  change,
  ctx,
  className,
}: {
  change: PendingChange;
  ctx: DiffContext;
  className?: string;
}) {
  const { rows, source } = changeDiff(change, ctx);
  if (rows.length === 0) {
    return (
      <p
        className={cn(
          'rounded-xl border border-dashed border-border px-4 py-3 text-sm text-muted-foreground',
          className,
        )}
      >
        {source === 'snapshot' ? t('changes.noDiff.snapshot') : t('changes.noDiff')}
      </p>
    );
  }
  const hasBefore = rows.some((r) => r.before !== undefined);
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="min-w-0 overflow-hidden rounded-xl border border-border">
        <table className="w-full table-fixed border-collapse text-sm">
          <caption className="sr-only">{t('changes.diff', { summary: change.summary })}</caption>
          <colgroup>
            {/* The two value columns share what is left equally (fixed layout). */}
            <col className="w-[28%]" />
            {hasBefore && <col />}
            <col />
          </colgroup>
          <thead>
            <tr className="border-b border-border bg-muted">
              <th scope="col" className={DIFF_HEAD}>
                {t('changes.col.field')}
              </th>
              {hasBefore && (
                <th scope="col" className={cn(DIFF_HEAD, 'border-l border-border')}>
                  {source === 'snapshot' ? t('changes.col.snapshot') : t('changes.col.before')}
                </th>
              )}
              <th scope="col" className={cn(DIFF_HEAD, 'border-l border-border')}>
                {t('changes.col.after')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.field} className="border-b border-border last:border-b-0">
                <th
                  scope="row"
                  className={cn(DIFF_CELL, 'text-left font-normal text-muted-foreground')}
                >
                  {r.label}
                </th>
                {hasBefore && (
                  <td
                    className={cn(
                      DIFF_CELL,
                      'border-l border-border bg-destructive/5 text-muted-foreground line-through decoration-destructive/60',
                    )}
                  >
                    {r.before ?? '—'}
                  </td>
                )}
                <td className={cn(DIFF_CELL, 'border-l border-border bg-success/5 font-medium')}>
                  {r.after}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hasBefore && source === 'current' && (
        <p className="text-xs leading-4 text-pretty text-muted-foreground">
          {t('changes.diff.currentNote')}
        </p>
      )}
    </div>
  );
}
