import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { createApi } from './api';
import { ApiProvider } from './app/api-context';
import { App } from './app/App';
import { notifyUnauthorized, SessionProvider } from './app/session';
import { applyTheme, loadThemeChoice } from './app/theme';
import { detectLocale, setLocale } from './i18n';
import './styles/index.css';

// Before the first frame, so neither the theme nor the language flickers.
applyTheme(loadThemeChoice());
setLocale(detectLocale());

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');

void createApi({ onUnauthorized: notifyUnauthorized }).then((api) => {
  createRoot(root).render(
    <StrictMode>
      <ApiProvider api={api}>
        <SessionProvider>
          <App />
        </SessionProvider>
      </ApiProvider>
    </StrictMode>,
  );
});
