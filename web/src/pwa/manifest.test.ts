import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PWA_PUBLIC_ASSETS } from './assets.ts'
import { copyPwaAssets } from './copyPwaAssets.ts'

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
    expect(manifest.start_url).toBe('./')
    expect(manifest.scope).toBe('./')
    expect(manifest.display).toBe('standalone')
    expect(manifest.background_color).toBe('#f8fafc')
    expect(manifest.theme_color).toBe('#38bdf8')
    expect(manifest.icons?.map((icon) => icon.sizes).sort()).toEqual([
      '192x192',
      '512x512',
      '512x512',
    ])
    expect(manifest.icons?.some((icon) => icon.purpose === 'maskable')).toBe(true)
    expect(manifest.icons?.some((icon) => icon.purpose === 'any' && icon.sizes === '192x192')).toBe(
      true,
    )
    expect(manifest.icons?.some((icon) => icon.purpose === 'any' && icon.sizes === '512x512')).toBe(
      true,
    )
  })

  it('links manifest and theme-color from index.html for Vite base rewriting', () => {
    const html = readFileSync(path.join(webRoot, 'index.html'), 'utf8')
    expect(html).toMatch(/rel=["']manifest["']/)
    expect(html).toMatch(/%BASE_URL%manifest\.webmanifest/)
    expect(html).toMatch(/name=["']theme-color["'][^>]*content=["']#38bdf8["']/)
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
