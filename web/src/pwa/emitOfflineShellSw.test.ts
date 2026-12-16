import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { PWA_LEGACY_ICONS, PWA_PRECACHE_ASSETS } from './assets.ts'
import { copyPwaAssets } from './copyPwaAssets.ts'
import { emitOfflineShellSw } from './emitOfflineShellSw.ts'

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const publicDir = path.join(webRoot, 'public')

describe('emitOfflineShellSw (#152)', () => {
  let outDir = ''

  afterEach(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true })
    outDir = ''
  })

  it('writes sw.js with /app/ shell assets and no private URLs', () => {
    outDir = mkdtempSync(path.join(tmpdir(), 'pwa-sw-'))
    writeFileSync(path.join(outDir, 'index.html'), '<html></html>')
    mkdirSync(path.join(outDir, 'assets'), { recursive: true })
    writeFileSync(path.join(outDir, 'assets', 'index-abc.js'), 'console.log(1)')
    copyPwaAssets(publicDir, outDir)

    const result = emitOfflineShellSw(outDir, '/app/')
    expect(existsSync(result.swFile)).toBe(true)
    expect(result.shellUrl).toBe('/app/index.html')
    expect(result.precacheUrls).toEqual(
      expect.arrayContaining([
        '/app/index.html',
        '/app/assets/index-abc.js',
        ...PWA_PRECACHE_ASSETS.map((rel) => `/app/${rel}`),
      ]),
    )
    for (const legacy of PWA_LEGACY_ICONS) {
      expect(result.precacheUrls).not.toContain(`/app/${legacy}`)
      expect(existsSync(path.join(outDir, legacy))).toBe(true)
    }
    expect(result.precacheUrls.every((url) => url.startsWith('/app/'))).toBe(true)
    expect(result.precacheUrls.some((url) => url.includes('/later'))).toBe(false)

    const source = readFileSync(result.swFile, 'utf8')
    expect(source).toContain(result.cacheName)
    expect(source).toContain('/app/index.html')
    expect(source).not.toContain('mockServiceWorker')
  })

  it('changes cacheName when fixed-name asset content changes', () => {
    outDir = mkdtempSync(path.join(tmpdir(), 'pwa-sw-'))
    writeFileSync(path.join(outDir, 'index.html'), '<html></html>')
    mkdirSync(path.join(outDir, 'assets'), { recursive: true })
    writeFileSync(path.join(outDir, 'assets', 'index-abc.js'), 'console.log(1)')
    copyPwaAssets(publicDir, outDir)

    const first = emitOfflineShellSw(outDir, '/app/')
    writeFileSync(
      path.join(outDir, 'manifest.webmanifest'),
      `${readFileSync(path.join(outDir, 'manifest.webmanifest'), 'utf8')}\n`,
    )
    const second = emitOfflineShellSw(outDir, '/app/')
    expect(second.precacheUrls).toEqual(first.precacheUrls)
    expect(second.cacheName).not.toBe(first.cacheName)
  })
})
