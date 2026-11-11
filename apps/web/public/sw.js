/* 构建时注入版本与完整静态资源清单。等待用户确认后才切换版本，
 * 同一缓存中的 HTML 和脚本始终属于同一次构建。API/同步响应不进入缓存。 */
const CACHE_PREFIX = `md-editor:${self.registration.scope}:`;
const CACHE = `${CACHE_PREFIX}__BUILD_ID__`;
const PRECACHE = /* __PRECACHE__ */ [];
const INDEX = new URL('index.html', self.registration.scope).href;
const ASSETS = new Set(PRECACHE.map((path) => new URL(path, self.registration.scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([...ASSETS])));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key))))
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
  const isAppPage = req.mode === 'navigate'
    && (url.origin + url.pathname === self.registration.scope || url.origin + url.pathname === INDEX);
  const key = isAppPage ? INDEX : url.href;
  if (!isAppPage && !ASSETS.has(key)) return;
  event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(key)) ?? fetch(req)));
});
