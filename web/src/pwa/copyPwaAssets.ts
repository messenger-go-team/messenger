import { cpSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { PWA_PUBLIC_ASSETS } from './assets.ts'

/** Copies PWA files from `publicDir` into Vite `outDir` without shipping MSW. */
export function copyPwaAssets(publicDir: string, outDir: string): string[] {
  const copied: string[] = []
  for (const rel of PWA_PUBLIC_ASSETS) {
    const src = path.join(publicDir, rel)
    if (!existsSync(src)) {
      throw new Error(`PWA asset missing: ${src}`)
    }
    const dest = path.join(outDir, rel)
    mkdirSync(path.dirname(dest), { recursive: true })
    cpSync(src, dest)
    copied.push(rel)
  }
  return copied
}
