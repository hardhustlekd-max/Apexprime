import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { ClientCache } from './core/clientCache.js';
import './index.css';

// Register Service Worker in production only; unregister any legacy dev-sw.js in dev
if (import.meta.env.PROD) {
  const updateSW = registerSW({
    immediate: true,
    onRegisteredSW(_swUrl, _registration) {
      // Background SW registered; do not trigger SW updates on focus/visibility switch
    },
    onNeedRefresh() {
      // autoUpdate applies cleanly on next reload/navigation; keep current workspace intact
      void updateSW(false).catch(() => {});
    },
  });
} else if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => {
      for (const reg of regs) {
        const scriptUrl =
          reg.active?.scriptURL || reg.installing?.scriptURL || reg.waiting?.scriptURL || '';
        if (scriptUrl.includes('dev-sw')) {
          void reg.unregister();
        }
      }
    })
    .catch(() => {});
}

// Restore the cross-close (Dexie) cache into the RAM maps BEFORE the first
// paint, so a reopened app shows the last cached fixtures/history/bets
// immediately instead of an empty screen. sessionStorage alone cannot do
// this — it is discarded when the tab/app is closed. Capped at 800 ms so a
// slow IndexedDB can never stall boot; on failure the app just fetches.
void (async () => {
  try {
    await Promise.race([
      ClientCache.restoreFromDexie(),
      new Promise((resolve) => setTimeout(resolve, 800)),
    ]);
  } catch {}
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
})();
