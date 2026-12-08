const APP_CACHE = 'anna-delivery-app-v1';
const OCR_CACHE = 'anna-delivery-ocr-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith('anna-delivery-app-') && key !== APP_CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

function isOcrDownload(url) {
  return url.hostname === 'paddle-model-ecology.bj.bcebos.com' ||
    (url.hostname === 'cdn.jsdelivr.net' && (
      url.pathname.includes('/onnxruntime-web@1.31.1/') ||
      url.pathname.includes('/tesseract.js@5.1.1/') ||
      url.pathname.includes('/@tesseract.js-data/eng/')
    ));
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok || response.type === 'opaque') {
      try { await cache.put(request, response.clone()); }
      catch (err) { console.warn('Could not save a cached app file.', err); }
    }
    return response;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}

async function networkFirst(request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      try { await cache.put(request, response.clone()); }
      catch (err) { console.warn('Could not update the app page cache.', err); }
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (isOcrDownload(url)) {
    event.respondWith(cacheFirst(request, OCR_CACHE));
    return;
  }

  if (url.origin !== self.location.origin || url.pathname.endsWith('/sw.js')) return;
  event.respondWith(request.mode === 'navigate'
    ? networkFirst(request)
    : cacheFirst(request, APP_CACHE));
});
