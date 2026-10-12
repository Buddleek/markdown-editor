/** PWA 更新流程：发现新 Service Worker 后提示；用户确认后立即接管并刷新。 */
let waitingWorker: ServiceWorker | null = null;

export function registerServiceWorker(onUpdateReady: () => void): void {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').then(
      (reg) => {
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          installing?.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              waitingWorker = installing;
              onUpdateReady();
            }
          });
        });
      },
      () => undefined,
    );
  });
}

export function applyUpdateAndReload(): void {
  waitingWorker?.postMessage('SKIP_WAITING');
  navigator.serviceWorker.addEventListener(
    'controllerchange',
    () => window.location.reload(),
    { once: true },
  );
}
