import React from 'react';
import ReactDOM from 'react-dom/client';
import './components/ui/tokens.css';
import './index.css';
import App from './App';
import AuthGate from './auth/AuthGate';
import OAuthDone from './components/OAuthDone';
import { installAuthFetchInterceptor } from './auth/authEvents';

installAuthFetchInterceptor();

const root = ReactDOM.createRoot(document.getElementById('root'));
// /oauth/done runs inside the OAuth popup: it only reports back to the chat window, so it needs no sign-in.
root.render(
  <React.StrictMode>
    {window.location.pathname === '/oauth/done' ? (
      <OAuthDone />
    ) : (
      <AuthGate>
        <App />
      </AuthGate>
    )}
  </React.StrictMode>
);
