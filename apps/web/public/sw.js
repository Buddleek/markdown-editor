/* Service Worker：首次成功加载后离线可重开（计划书 2.1 Web 离线）。
 * 策略：导航请求网络优先、失败回退缓存；静态资源缓存优先。
 * 更新：新 SW 安装后进入 waiting（不自动接管）；页面提示用户，确认后
 * postMessage SKIP_WAITING 才接管，controllerchange 后由页面刷新。
 * 发布流程：每次发版把 CACHE 版本号 +1（activate 时清理旧缓存与旧产物）。 */
const CACHE = 'md-editor-v2';
const PRECACHE = ['./', './index.html', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (event) => {
  // 不调用 skipWaiting：等页面确认（否则新 SW 立即接管，"刷新更新"
  // 按钮发出消息时已无事可做，controllerchange 也早已错过）
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put('./index.html', copy));
          return res;
        })
        .catch(() => caches.match('./index.html')),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ??
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
