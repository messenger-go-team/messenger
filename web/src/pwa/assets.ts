/** Change the URL when the icon changes, so installed PWAs detect the update. */
export const PWA_PRIMARY_ICON = 'icons/icon-192-v2.png'

/** Safari prefers this Home Screen art to the Android/web manifest icon. */
export const PWA_APPLE_TOUCH_ICON = 'icons/apple-touch-icon-v3.png'

/** PWA files to precache for the current app shell. */
export const PWA_PRECACHE_ASSETS = [
  'manifest.webmanifest',
  PWA_PRIMARY_ICON,
  'icons/icon-512-v2.png',
  'icons/icon-512-maskable-v2.png',
] as const

/** Already-cached manifests may still request these original URLs. Keep their original bytes. */
export const PWA_LEGACY_ICONS = [
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-512-maskable.png',
] as const

/** Static builds ship both current assets and legacy icon URLs (not precached by new SWs). */
export const PWA_PUBLIC_ASSETS = [
  ...PWA_PRECACHE_ASSETS,
  PWA_APPLE_TOUCH_ICON,
  ...PWA_LEGACY_ICONS,
] as const

export type PwaPublicAsset = (typeof PWA_PUBLIC_ASSETS)[number]
