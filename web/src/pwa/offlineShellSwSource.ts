import { pushSource } from './pushSource.ts'
import { PRIVATE_PATH_PREFIXES } from './privatePaths.ts'

export interface OfflineShellSwOptions {
  /** Имя Cache Storage, например tiding-shell-a1b2c3d4e5f6 */
  cacheName: string
  /** Абсолютные пути с base, например /app/index.html */
  precacheUrls: readonly string[]
  /** Документ оболочки для offline navigate fallback */
  shellUrl: string
}

/**
 * Собирает самодостаточный service worker: precache только allowlist,
 * API/WS не перехватываются, runtime-ответы в кеш не пишутся.
 */
export function buildOfflineShellSw(options: OfflineShellSwOptions): string {
  const { cacheName, precacheUrls, shellUrl } = options
  if (precacheUrls.length === 0) {
    throw new Error('offline shell SW: пустой precache')
  }
  if (!precacheUrls.includes(shellUrl)) {
    throw new Error(`offline shell SW: shellUrl ${shellUrl} нет в precache`)
  }

  const prefixesJson = JSON.stringify([...PRIVATE_PATH_PREFIXES])
  const precacheJson = JSON.stringify([...precacheUrls])
  const manifestJson = JSON.stringify(
    precacheUrls.find((url) => url.endsWith('/manifest.webmanifest')) ?? null,
  )
  const cacheJson = JSON.stringify(cacheName)
  const shellJson = JSON.stringify(shellUrl)

  return `/* tiding offline shell (#152) — generated, do not edit */
const CACHE = ${cacheJson};
const PRECACHE = ${precacheJson};
const MANIFEST = ${manifestJson};
const SHELL = ${shellJson};
const PRIVATE_PREFIXES = ${prefixesJson};
${pushSource}

function isPrivatePath(pathname) {
  const path = pathname.startsWith('/') ? pathname : '/' + pathname;
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  for (const prefix of PRIVATE_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(prefix + '/')) return true;
  }
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // A new shell must not precache the previous manifest from the browser's HTTP cache.
      .then((cache) => cache.addAll(PRECACHE.map((url) =>
        url === MANIFEST ? new Request(new URL(url, self.location.href), { cache: 'reload' }) : url,
      )))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('tiding-shell-') && key !== CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isSwRemovedResponse(res) {
  if (res.status === 404 || res.status === 410) return true;
  if (!res.ok) return false;
  const contentType = res.headers.get('content-type') || '';
  return !/javascript/i.test(contentType);
}

function removeSelfIfRolledBack() {
  return fetch(self.location.href, { cache: 'no-store' })
    .then((res) => {
      if (!isSwRemovedResponse(res)) return;
      return caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) => key.startsWith('tiding-shell-'))
              .map((key) => caches.delete(key)),
          ),
        )
        .then(() => self.registration.unregister());
    })
    .catch(() => undefined);
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isPrivatePath(url.pathname)) return;

  if (request.mode === 'navigate') {
    const networkFetch = fetch(request);
    event.respondWith(
      networkFetch.catch(() => caches.open(CACHE).then((cache) => cache.match(SHELL))),
    );
    // waitUntil must be called synchronously inside the fetch listener.
    event.waitUntil(networkFetch.then(() => removeSelfIfRolledBack(), () => undefined));
    return;
  }

  if (request.method !== 'GET') return;

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) return cached;
      return fetch(request);
    }),
  );
});
`
}
