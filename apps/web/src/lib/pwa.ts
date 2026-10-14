/** PWA 更新流程：发现新 Service Worker 后提示；用户确认后立即接管并刷新。 */
let waitingWorker: ServiceWorker | null = null;

export function registerServiceWorker(onUpdateReady: () => void): void {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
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
  };
  // CR11：App 在异步工作区初始化后才挂载，load 事件可能已经错过——
  // 就绪时立即注册，否则只监听一次 load
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

export function applyUpdateAndReload(): void {
  waitingWorker?.postMessage('SKIP_WAITING');
  navigator.serviceWorker.addEventListener(
    'controllerchange',
    () => window.location.reload(),
    { once: true },
  );
  // 兜底：新 SW 因异常未能接管时也强制刷新（网络优先策略会拿到新页面）
  window.setTimeout(() => window.location.reload(), 3000);
}
