import { createRoot } from 'react-dom/client';
import { App } from './App';
import { currentRoute } from './alerts/router';
import { ReportView } from './ui/ReportView';
import { WatchView } from './ui/WatchView';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing');

// Two read-only surfaces share the same bundle as the bedside app. Both are
// derived from the URL only: /watch/<pair_code> and /report/<share_token>, with
// an optional #/watch/... hash form for static hosts without rewrite rules.
const route = currentRoute();
createRoot(root).render(
  route.name === 'watch' ? (
    <WatchView pairCode={route.pairCode} />
  ) : route.name === 'report' ? (
    <ReportView shareToken={route.shareToken} />
  ) : (
    <App />
  ),
);

// The offline shell and the WASM binary are cached for the next session. Nothing
// in the service worker touches the microphone stream.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
