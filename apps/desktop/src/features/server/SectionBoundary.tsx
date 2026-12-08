import { Component, type ErrorInfo, type ReactNode } from 'react';

import { reportToCore } from '../../boot';
import { t } from '../../shared/i18n';
import { ErrorState } from '../../shared/ui/error-state';

interface Props {
  /** The section's name, for the message. */
  name: string;
  children: ReactNode;
}

/**
 * Keeps a render error inside one server section: the section shows an error
 * with a «reopen» button instead of the whole window falling back to the
 * app-wide error screen. The terminal and the SSH session are siblings of the
 * section, so they keep running.
 */
export class SectionBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportToCore(
      'error',
      `section «${this.props.name}» render error: ${error.stack ?? error.message}\n${info.componentStack ?? ''}`,
    );
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col p-4">
        <ErrorState
          title={t('ui3.layout.section.crashed', { name: this.props.name })}
          message={t('ui3.layout.section.crashedHint')}
          details={this.state.error.stack ?? this.state.error.message}
          retryLabel={t('ui3.layout.section.reopen')}
          onRetry={() => this.setState({ error: null })}
        />
      </div>
    );
  }
}
