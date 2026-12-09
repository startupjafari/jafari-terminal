import type { ReactNode } from 'react';
import { MonitorSmartphone, UsersRound } from 'lucide-react';

import { Dialog } from '../../components/Dialog';
import { t } from '../../shared/i18n';
import { answerFirstRun, useFirstRun } from './firstRun';
import { openTeamSignIn } from './ui';

/**
 * The first start's one step: «Как будете работать?» — without an account
 * (the app exactly as it is) or in a company's team. Shown once, on a fresh
 * installation only (`firstRun.ts`); closing it is «Без аккаунта». The choice
 * can be changed at any time in Настройки → Аккаунт.
 */
export function FirstRunDialog() {
  const open = useFirstRun((s) => s.open);
  const personal = () => answerFirstRun('personal');
  return (
    <Dialog
      open={open}
      title={t('team.firstRun.title')}
      description={t('team.firstRun.description')}
      onClose={personal}
      width={520}
    >
      <div className="flex flex-col gap-2">
        <ModeChoice
          autoFocus
          icon={<MonitorSmartphone size={16} />}
          title={t('team.firstRun.personal.title')}
          hint={t('team.firstRun.personal.hint')}
          onClick={personal}
        />
        <ModeChoice
          icon={<UsersRound size={16} />}
          title={t('team.firstRun.team.title')}
          hint={t('team.firstRun.team.hint')}
          onClick={() => {
            answerFirstRun('team');
            openTeamSignIn();
          }}
        />
      </div>
    </Dialog>
  );
}

function ModeChoice({
  icon,
  title,
  hint,
  onClick,
  autoFocus,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  onClick: () => void;
  autoFocus?: boolean;
}) {
  return (
    <button
      type="button"
      data-autofocus={autoFocus ? '' : undefined}
      onClick={onClick}
      className="flex w-full items-start gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors outline-none hover:border-ring/50 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground"
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="text-heading text-foreground">{title}</span>
        <span className="text-body text-muted-foreground">{hint}</span>
      </span>
    </button>
  );
}
