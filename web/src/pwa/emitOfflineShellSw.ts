import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PWA_PUBLIC_ASSETS } from './assets.ts'
import { buildOfflineShellSw } from './offlineShellSwSource.ts'
import { isPrivateHttpPath } from './privatePaths.ts'

function joinUrl(base: string, rel: string): string {
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  const clean = rel.replace(/^\//, '')
  return `${normalizedBase}${clean}`
}

/** Собирает относительные пути файлов под каталогом (например assets/). */
function listFilesRecursive(rootDir: string, prefix = ''): string[] {
  if (!existsSync(rootDir)) return []
  const out: string[] = []
  for (const name of readdirSync(rootDir)) {
    const abs = path.join(rootDir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    if (statSync(abs).isDirectory()) {
      out.push(...listFilesRecursive(abs, rel))
    } else {
      out.push(rel.split(path.sep).join('/'))
    }
  }
  return out
}

export interface EmitOfflineShellSwResult {
  swFile: string
  cacheName: string
  precacheUrls: string[]
  shellUrl: string
}

/**
 * Пишет `sw.js` в outDir после Vite build + copyPwaAssets.
 * Precache: index.html, hashed assets, манифест и иконки — без API и без MSW.
 */
export function emitOfflineShellSw(outDir: string, base: string): EmitOfflineShellSwResult {
  const relative = new Set<string>(['index.html', ...PWA_PUBLIC_ASSETS])
  for (const asset of listFilesRecursive(path.join(outDir, 'assets'), 'assets')) {
    relative.add(asset)
  }

  const precacheUrls = [...relative].map((rel) => joinUrl(base, rel)).sort()
  const shellUrl = joinUrl(base, 'index.html')

  for (const url of precacheUrls) {
    const pathname = new URL(url, 'https://example.test').pathname
    if (isPrivateHttpPath(pathname)) {
      throw new Error(`offline shell SW: приватный URL в precache: ${url}`)
    }
  }

  const version = createHash('sha256').update(precacheUrls.join('\n')).digest('hex').slice(0, 12)
  const cacheName = `tiding-shell-${version}`
  const source = buildOfflineShellSw({ cacheName, precacheUrls, shellUrl })
  const swFile = path.join(outDir, 'sw.js')
  writeFileSync(swFile, source, 'utf8')

  return { swFile, cacheName, precacheUrls, shellUrl }
}
