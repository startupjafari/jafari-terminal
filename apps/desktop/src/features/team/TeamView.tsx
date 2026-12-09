import { PanelLayout } from '../../shared/ui/panel';
import { t } from '../../shared/i18n';
import { TeamServersPanel } from './TeamServersPanel';

/** The «Команда» page: the team space's servers, the whole work area wide. */
export function TeamView() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">{t('team.title')}</h1>
      <PanelLayout>
        <TeamServersPanel className="flex-1" />
      </PanelLayout>
    </div>
  );
}
