import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/globals.css';
import './i18n';
import { PlatformApp } from './PlatformApp';
import { takeSetupToken } from './setupToken';

// Before anything is drawn: the token must not stay in the address bar.
const setupToken = takeSetupToken();

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element #root not found in platform.html');

createRoot(rootEl).render(
  <StrictMode>
    <PlatformApp initialSetupToken={setupToken} />
  </StrictMode>,
);
