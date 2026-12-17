import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PWA_LEGACY_ICONS, PWA_PRECACHE_ASSETS, PWA_PUBLIC_ASSETS } from './assets.ts'
import { copyPwaAssets } from './copyPwaAssets.ts'
import { pwaHeadTags, pwaHeadTagsPlugin } from './headTags.ts'

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const publicDir = path.join(webRoot, 'public')

describe('PWA manifest (#151)', () => {
  it('ships required public assets on disk', () => {
    for (const rel of PWA_PUBLIC_ASSETS) {
      expect(existsSync(path.join(publicDir, rel)), rel).toBe(true)
    }
    expect(existsSync(path.join(publicDir, 'mockServiceWorker.js'))).toBe(true)
  })

  it('declares name, icons, colors, scope, start_url, and standalone', () => {
    const raw = readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8')
    const manifest = JSON.parse(raw) as {
      id?: string
      name?: string
      short_name?: string
      start_url?: string
      scope?: string
      display?: string
      background_color?: string
      theme_color?: string
      icons?: Array<{ src: string; sizes: string; type: string; purpose?: string }>
    }

    expect(manifest.name).toBe('Tiding')
    expect(manifest.short_name).toBe('Tiding')
    // No explicit id: the browser's app identity must still resolve from the same start_url.
    expect(manifest.id).toBeUndefined()
    expect(manifest.start_url).toBe('./')
    expect(manifest.scope).toBe('./')
    expect(manifest.display).toBe('standalone')
    expect(manifest.background_color).toBe('#f8fafc')
    expect(manifest.theme_color).toBe('#38bdf8')
    expect(manifest.icons).toEqual([
      { src: 'icons/icon-192-v2.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icons/icon-512-v2.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: 'icons/icon-512-maskable-v2.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ])
    expect(manifest.icons?.map((icon) => icon.src)).toEqual(PWA_PRECACHE_ASSETS.slice(1))
    for (const legacy of PWA_LEGACY_ICONS) {
      expect(manifest.icons?.some((icon) => icon.src === legacy)).toBe(false)
    }
  })

  it('keeps theme-color in index.html and leaves PWA links to the plugin', () => {
    const html = readFileSync(path.join(webRoot, 'index.html'), 'utf8')
    expect(html).toMatch(/name=["']theme-color["'][^>]*content=["']#38bdf8["']/)
    expect(html).not.toMatch(/rel=["'](manifest|apple-touch-icon)["']/)
    expect(html).not.toContain('%BASE_URL%')
  })

  it.each([
    ['/', '/manifest.webmanifest', '/icons/apple-touch-icon-v3.png'],
    ['/app/', '/app/manifest.webmanifest', '/app/icons/apple-touch-icon-v3.png'],
  ])('resolves PWA links against base %s', (base, manifestHref, iconHref) => {
    expect(pwaHeadTags(base).map((tag) => tag.attrs)).toEqual([
      { rel: 'manifest', href: manifestHref },
      { rel: 'apple-touch-icon', href: iconHref },
    ])
  })

  it('applies base /app/ once in the dev server HTML, including deep routes', async () => {
    const { createServer } = await import('vite')
    const server = await createServer({
      configFile: false,
      root: webRoot,
      base: '/app/',
      logLevel: 'silent',
      plugins: [pwaHeadTagsPlugin()],
      server: { middlewareMode: true, hmr: false, ws: false },
    })
    try {
      const source = readFileSync(path.join(webRoot, 'index.html'), 'utf8')
      for (const url of ['/app/', '/app/chats/1']) {
        const html = await server.transformIndexHtml(url, source)
        expect(html).toContain('<link rel="manifest" href="/app/manifest.webmanifest">')
        expect(html).toContain(
          '<link rel="apple-touch-icon" href="/app/icons/apple-touch-icon-v3.png">',
        )
        expect(html).not.toContain('/app/app/')
      }
    } finally {
      await server.close()
    }
  })

  it('copies PWA assets into outDir without the MSW worker', async () => {
    const { mkdtempSync, rmSync, existsSync: exists } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const outDir = mkdtempSync(path.join(tmpdir(), 'pwa-dist-'))
    try {
      const copied = copyPwaAssets(publicDir, outDir)
      expect(copied).toEqual([...PWA_PUBLIC_ASSETS])
      for (const rel of PWA_PUBLIC_ASSETS) {
        expect(exists(path.join(outDir, rel)), rel).toBe(true)
      }
      expect(exists(path.join(outDir, 'mockServiceWorker.js'))).toBe(false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
