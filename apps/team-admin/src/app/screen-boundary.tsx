import { Component, type ErrorInfo, type ReactNode } from 'react';

import { t } from '../i18n';
import { ErrorState } from '../ui/error-state';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Catches a screen that throws while rendering or whose chunk fails to load
 * (`React.lazy` remembers a failed import until the page reloads). Without it
 * the whole console unmounts into a blank page; with it the shell stays, the
 * screen shows the error and «Reload the page». The caller keys it by screen,
 * so moving to another section starts clean.
 */
export class ScreenBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Screen failed to render', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <ErrorState
        title={t('app.screenFailed.title')}
        message={t('app.screenFailed.message')}
        details={error.stack ?? error.message}
        retryLabel={t('app.screenFailed.reload')}
        onRetry={() => window.location.reload()}
      />
    );
  }
}
