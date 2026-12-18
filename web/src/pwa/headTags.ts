import type { HtmlTagDescriptor, Plugin } from 'vite'
import { PWA_APPLE_TOUCH_ICON } from './assets.ts'

/** Manifest and apple-touch-icon links resolved against Vite `base` (`/` or `/app/`). */
export function pwaHeadTags(base: string): HtmlTagDescriptor[] {
  return [
    {
      tag: 'link',
      attrs: { rel: 'manifest', href: `${base}manifest.webmanifest` },
      injectTo: 'head',
    },
    {
      tag: 'link',
      attrs: { rel: 'apple-touch-icon', href: `${base}${PWA_APPLE_TOUCH_ICON}` },
      injectTo: 'head',
    },
  ]
}

/**
 * Injects PWA links after Vite's own URL rewriting. Links written in index.html get
 * `base` applied twice in dev (`%BASE_URL%` → `/app/app/…`), and with `publicDir: false`
 * the build leaves `/…` and `./…` untouched, which breaks under `/app/` and deep routes.
 */
export function pwaHeadTagsPlugin(): Plugin {
  let base = '/'
  return {
    name: 'pwa-head-tags',
    configResolved(config) {
      base = config.base
    },
    transformIndexHtml: {
      order: 'post',
      handler: () => pwaHeadTags(base),
    },
  }
}
