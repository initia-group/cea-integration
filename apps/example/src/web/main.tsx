import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

const root = document.getElementById('root');

if (root === null) {
  throw new Error('Missing application root element');
}

createRoot(root).render(
  <StrictMode>
    <App path={window.location.pathname} search={window.location.search} />
  </StrictMode>,
);
