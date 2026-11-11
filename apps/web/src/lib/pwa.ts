/** PWA 更新流程：发现新 Service Worker 后提示；用户确认后接管并刷新。 */
let waitingWorker: ServiceWorker | null = null;

export function registerServiceWorker(onUpdateReady: () => void): () => void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return () => {};
  let disposed = false;
  const cleanups: Array<() => void> = [];
  const announce = (worker: ServiceWorker | null) => {
    if (disposed || !worker || !navigator.serviceWorker.controller) return;
    waitingWorker = worker;
    onUpdateReady();
  };
  const register = () => {
    void navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (disposed) return;
      announce(reg.waiting);
      const watchInstalling = () => {
        const worker = reg.installing;
        if (!worker) return;
        const changed = () => {
          if (worker.state === 'installed') announce(worker);
        };
        worker.addEventListener('statechange', changed);
        cleanups.push(() => worker.removeEventListener('statechange', changed));
        changed();
      };
      reg.addEventListener('updatefound', watchInstalling);
      cleanups.push(() => reg.removeEventListener('updatefound', watchInstalling));
      watchInstalling();
    }, () => undefined);
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
  return () => {
    disposed = true;
    window.removeEventListener('load', register);
    for (const cleanup of cleanups) cleanup();
  };
}

export function applyUpdateAndReload(): void {
  if (!waitingWorker || waitingWorker.state === 'redundant') return;
  navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
  waitingWorker.postMessage('SKIP_WAITING');
}
