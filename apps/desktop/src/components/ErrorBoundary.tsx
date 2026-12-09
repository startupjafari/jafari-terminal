import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

import { reportToCore } from '../boot';
import { t } from '../shared/i18n';
import { Button } from '../shared/ui/button';
import { ErrorState } from '../shared/ui/error-state';

/**
 * A render error shows a recoverable screen instead of a blank window: the same
 * `ErrorState` as a failed section (message, collapsible stack, «Попробовать снова»),
 * plus «Перезагрузить интерфейс» — the reload that always gets the window back.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportToCore(
      'error',
      `render error: ${error.stack ?? error.message}\n${info.componentStack ?? ''}`,
    );
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex h-full min-h-0 flex-col bg-background p-(--panel-inset) text-foreground">
        <ErrorState
          title={t('ui4.states.app.crashed')}
          message={
            <>
              <span data-selectable="" className="font-mono text-mono">
                {error.message}
              </span>
              <br />
              {t('ui4.states.app.crashedHint')}
            </>
          }
          details={error.stack ?? undefined}
          retryLabel={t('ui4.states.app.retry')}
          onRetry={() => this.setState({ error: null })}
          actions={
            <Button onClick={() => location.reload()}>
              <RefreshCw aria-hidden />
              {t('ui4.states.app.reload')}
            </Button>
          }
        />
      </div>
    );
  }
}
