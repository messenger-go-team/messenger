import { describe, expect, it, vi } from 'vitest'
import { buildOfflineShellSw } from './offlineShellSwSource.ts'
import { isPrivateHttpPath } from './privatePaths.ts'

describe('buildOfflineShellSw (#152)', () => {
  const shellUrl = '/app/index.html'
  const precache = [
    shellUrl,
    '/app/assets/index-abc.js',
    '/app/manifest.webmanifest',
    '/app/icons/icon-192-v2.png',
  ]

  it('embeds shell-only precache and private prefixes', () => {
    const source = buildOfflineShellSw({
      cacheName: 'tiding-shell-deadbeef',
      precacheUrls: precache,
      shellUrl,
    })

    expect(source).toContain('tiding-shell-deadbeef')
    expect(source).toContain('/app/index.html')
    expect(source).toContain('skipWaiting')
    expect(source).toContain('clients.claim')
    expect(source).toContain('/later')
    expect(source).toContain('/ws')
    expect(source).toContain('/auth')
    expect(source).not.toMatch(/cache\.put\(/)
    for (const url of precache) {
      expect(isPrivateHttpPath(new URL(url, 'https://example.test').pathname)).toBe(false)
    }
  })

  it('rejects empty precache or missing shell', () => {
    expect(() =>
      buildOfflineShellSw({ cacheName: 'tiding-shell-x', precacheUrls: [], shellUrl }),
    ).toThrow(/пустой/)
    expect(() =>
      buildOfflineShellSw({
        cacheName: 'tiding-shell-x',
        precacheUrls: ['/app/assets/a.js'],
        shellUrl,
      }),
    ).toThrow(/shellUrl/)
  })

  describe('generated fetch behavior', () => {
    interface FakeFetchEvent {
      request: { url: string; mode: string; method: string }
      respondWith: (promise: Promise<unknown>) => void
      waitUntil: (promise: Promise<unknown>) => void
    }

    function runSw(fetchMock: (input: unknown, init?: unknown) => Promise<unknown>) {
      const source = buildOfflineShellSw({
        cacheName: 'tiding-shell-deadbeef',
        precacheUrls: precache,
        shellUrl,
      })
      const listeners = new Map<string, (event: unknown) => void>()
      const deletedCaches: string[] = []
      const unregisterCalls: number[] = []
      const addAll = vi.fn<(urls: Array<string | Request>) => Promise<void>>()
      addAll.mockResolvedValue(undefined)
      const skipWaiting = vi.fn().mockResolvedValue(undefined)
      const match = vi.fn(async (req: unknown) =>
        req === shellUrl ? { status: 200, body: 'cached-shell' } : undefined,
      )
      const put = vi.fn().mockResolvedValue(undefined)
      const openCache = vi.fn(async () => ({ match, put, addAll }))
      const respondWith = vi.fn<(promise: Promise<unknown>) => void>()
      const fakeCaches = {
        open: openCache,
        keys: async () => ['tiding-shell-deadbeef', 'other-cache'],
        delete: async (key: string) => {
          deletedCaches.push(key)
          return true
        },
      }
      const fakeSelf = {
        location: {
          origin: 'https://staging.tidingm.ru',
          href: 'https://staging.tidingm.ru/app/sw.js',
        },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn)
        },
        skipWaiting,
        clients: { claim: async () => undefined },
        registration: {
          unregister: async () => {
            unregisterCalls.push(1)
            return true
          },
        },
      }
      // Execute generated SW code in an isolated function scope with mocked SW globals.
      const runner = new Function('self', 'caches', 'fetch', source) as (
        selfObj: typeof fakeSelf,
        cachesObj: typeof fakeCaches,
        fetchFn: typeof fetchMock,
      ) => void
      runner(fakeSelf, fakeCaches, fetchMock)

      async function dispatchFetch(url: string, mode = 'navigate', method = 'GET') {
        const handler = listeners.get('fetch')
        if (!handler) throw new Error('no fetch listener')
        let responsePromise: Promise<unknown> | undefined
        const waitPromises: Promise<unknown>[] = []
        const event: FakeFetchEvent = {
          request: { url, mode, method },
          respondWith: (p) => {
            respondWith(p)
            responsePromise = p
          },
          waitUntil: (p) => {
            waitPromises.push(p)
          },
        }
        handler(event)
        const response = await responsePromise
        await Promise.all(waitPromises)
        return response
      }

      return {
        deletedCaches,
        unregisterCalls,
        addAll,
        match,
        put,
        openCache,
        respondWith,
        skipWaiting,
        async dispatchInstall() {
          const handler = listeners.get('install')
          if (!handler) throw new Error('no install listener')
          const waitPromises: Promise<unknown>[] = []
          handler({ waitUntil: (p: Promise<unknown>) => waitPromises.push(p) })
          await Promise.all(waitPromises)
        },
        dispatchFetch,
        dispatchNavigate(url = 'https://staging.tidingm.ru/app/') {
          return dispatchFetch(url)
        },
      }
    }

    it('reloads only the manifest from the network during precache', async () => {
      const sw = runSw(vi.fn())
      await sw.dispatchInstall()

      expect(sw.addAll).toHaveBeenCalledTimes(1)
      const [requests] = sw.addAll.mock.calls[0]!
      expect(requests.filter((request) => typeof request === 'string')).toEqual(
        precache.filter((url) => url !== '/app/manifest.webmanifest'),
      )
      const manifest = requests.find((request) => typeof request !== 'string')
      expect(manifest?.url).toBe('https://staging.tidingm.ru/app/manifest.webmanifest')
      expect(manifest?.cache).toBe('reload')
      expect(sw.skipWaiting).toHaveBeenCalledTimes(1)
    })

    it('does not replace the active worker if precache fails', async () => {
      const sw = runSw(vi.fn())
      sw.addAll.mockRejectedValueOnce(new Error('manifest unavailable'))

      await expect(sw.dispatchInstall()).rejects.toThrow('manifest unavailable')
      expect(sw.skipWaiting).not.toHaveBeenCalled()
    })

    it('unregisters and clears tiding-shell caches when /app/sw.js returns 404 after rollback', async () => {
      const sw = runSw(async (input) => {
        if (input === 'https://staging.tidingm.ru/app/sw.js') {
          return { ok: false, status: 404, headers: new Headers() }
        }
        return { ok: true, status: 200, body: 'rolled-back-html' }
      })

      const res = await sw.dispatchNavigate()
      expect(res).toEqual({ ok: true, status: 200, body: 'rolled-back-html' })
      expect(sw.deletedCaches).toEqual(['tiding-shell-deadbeef'])
      expect(sw.unregisterCalls).toHaveLength(1)
    })

    it('unregisters and clears caches when /app/sw.js falls back to HTML', async () => {
      const sw = runSw(async (input) => {
        if (input === 'https://staging.tidingm.ru/app/sw.js') {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          }
        }
        return { ok: true, status: 200, body: 'rolled-back-html' }
      })

      await sw.dispatchNavigate()
      expect(sw.deletedCaches).toEqual(['tiding-shell-deadbeef'])
      expect(sw.unregisterCalls).toHaveLength(1)
    })

    it('keeps SW and cache when /app/sw.js returns 200 JavaScript', async () => {
      const sw = runSw(async (input) => {
        if (input === 'https://staging.tidingm.ru/app/sw.js') {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/javascript' }),
          }
        }
        return { ok: true, status: 200, body: 'live-html' }
      })

      await sw.dispatchNavigate()
      expect(sw.deletedCaches).toEqual([])
      expect(sw.unregisterCalls).toHaveLength(0)
    })

    it('keeps SW and serves cached shell when offline (navigate fetch fails)', async () => {
      const sw = runSw(async () => {
        throw new TypeError('Failed to fetch')
      })

      const res = await sw.dispatchNavigate()
      expect(res).toEqual({ status: 200, body: 'cached-shell' })
      expect(sw.deletedCaches).toEqual([])
      expect(sw.unregisterCalls).toHaveLength(0)
    })

    it('serves a precached shell asset without a network fetch', async () => {
      const fetchMock = vi.fn()
      const sw = runSw(fetchMock)
      const cachedAsset = { status: 200, body: 'cached-asset' }
      sw.match.mockResolvedValueOnce(cachedAsset)

      expect(
        await sw.dispatchFetch('https://staging.tidingm.ru/app/assets/index-abc.js', 'cors'),
      ).toBe(cachedAsset)
      expect(sw.respondWith).toHaveBeenCalledOnce()
      expect(sw.openCache).toHaveBeenCalledWith('tiding-shell-deadbeef')
      expect(sw.match).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([
      ['/groups', 'cors', 'GET'],
      ['/groups/', 'navigate', 'GET'],
      ['/groups/link', 'cors', 'GET'],
      ['/groups/abc/link', 'cors', 'GET'],
      ['/groups/abc/link', 'navigate', 'GET'],
      ['/attachments/limits', 'cors', 'GET'],
      ['/chats/abc/attachments', 'cors', 'POST'],
      ['/chats/abc/attachments/file-id?download=1', 'cors', 'GET'],
      ['/chats/abc/attachments/file-id', 'navigate', 'GET'],
    ])(
      'leaves %s (%s %s) to the browser without caching or shell fallback',
      async (path, mode, method) => {
        const fetchMock = vi.fn(async () => {
          throw new TypeError('Failed to fetch')
        })
        const sw = runSw(fetchMock)

        expect(
          await sw.dispatchFetch(`https://staging.tidingm.ru${path}`, mode, method),
        ).toBeUndefined()
        expect(sw.respondWith).not.toHaveBeenCalled()
        expect(sw.openCache).not.toHaveBeenCalled()
        expect(sw.match).not.toHaveBeenCalled()
        expect(sw.put).not.toHaveBeenCalled()
        expect(sw.addAll).not.toHaveBeenCalled()
        expect(fetchMock).not.toHaveBeenCalled()
      },
    )
  })
})
