/** Relative paths under `web/public` that must ship in every static build (staging/prod). */
export const PWA_PUBLIC_ASSETS = [
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-512-maskable.png',
] as const

export type PwaPublicAsset = (typeof PWA_PUBLIC_ASSETS)[number]
