/* ChessBook Studio web app service worker:
   - keeps every file for offline use
   - adds cross-origin isolation headers (needed for SharedArrayBuffer)
   - routes /api/... requests to the Python backend running in the page */
const VERSION = 'cbs-v1';
const SHELL = ['./', './index.html', './manifest.webmanifest', './app/boot.js', './app/main.js', './app/engine.js', './app/boot.css',
  './app/backend-worker.js', './app/ort-worker.js', './app/icon-180.png', './app/icon-192.png', './app/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isolate(resp) {
  if (!resp || resp.status === 0 || resp.type === 'opaque') return resp;
  const h = new Headers(resp.headers);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

const NETWORK_FIRST = /(\/|index\.html|boot\.js|boot\.css|main\.js|engine\.js|backend-worker\.js|ort-worker\.js|manifest\.webmanifest)$/;

// On a local test server always prefer fresh files.
const DEV = ['localhost', '127.0.0.1'].includes(location.hostname);

async function fromCacheOrNetwork(req) {
  const cache = await caches.open(VERSION);
  const path = new URL(req.url).pathname;
  if (DEV || req.mode === 'navigate' || NETWORK_FIRST.test(path)) {
    try {
      const r = await fetch(req, { cache: 'no-cache' });
      if (r.ok) cache.put(req, r.clone());
      return r;
    } catch (e) {
      const c = await cache.match(req, { ignoreSearch: true });
      if (c) return c;
      throw e;
    }
  }
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const r = await fetch(req, { cache: 'no-cache' });
  if (r.ok) cache.put(req, r.clone());
  return r;
}

let seq = 0;
async function toBackend(event) {
  const req = event.request;
  const url = new URL(req.url);
  const client = await self.clients.get(event.clientId || event.resultingClientId)
    || (await self.clients.matchAll({ type: 'window' }))[0];
  if (!client) return new Response('{"detail":"App window not found"}', { status: 503 });
  const body = ['GET', 'HEAD'].includes(req.method) ? null : await req.arrayBuffer();
  const ch = new MessageChannel();
  const reply = new Promise((resolve) => { ch.port1.onmessage = (e) => resolve(e.data); });
  client.postMessage({
    type: 'api', id: ++seq,
    req: { method: req.method, path: url.pathname.slice(url.pathname.indexOf('/api/')), query: url.search.slice(1),
      headers: [...req.headers.entries()], body },
  }, [ch.port2].concat(body ? [body] : []));
  const r = await reply;
  return new Response(r.status === 204 || r.status === 304 ? null : r.body, { status: r.status, headers: r.headers });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.includes('/api/')) { event.respondWith(toBackend(event)); return; }
  if (event.request.method !== 'GET') return;
  event.respondWith(fromCacheOrNetwork(event.request).then(isolate));
});
