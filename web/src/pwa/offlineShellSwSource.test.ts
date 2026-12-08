import { describe, expect, it } from 'vitest'
import { buildOfflineShellSw } from './offlineShellSwSource.ts'
import { isPrivateHttpPath } from './privatePaths.ts'

describe('buildOfflineShellSw (#152)', () => {
  const shellUrl = '/app/index.html'
  const precache = [
    shellUrl,
    '/app/assets/index-abc.js',
    '/app/manifest.webmanifest',
    '/app/icons/icon-192.png',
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
})
