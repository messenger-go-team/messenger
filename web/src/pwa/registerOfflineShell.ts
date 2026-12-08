type OfflineShellEnv = {
  DEV: boolean
  VITE_API_MOCK?: string
  BASE_URL: string
}

/** Когда true — можно регистрировать SW офлайн-оболочки. */
export function canRegisterOfflineShell(env: OfflineShellEnv = import.meta.env): boolean {
  if (env.DEV) return false
  if (env.VITE_API_MOCK === 'true') return false
  return true
}

/**
 * Регистрирует офлайн-оболочку только в production-сборке без MSW (#152).
 * Scope = BASE_URL (`/app/` на staging).
 */
export async function registerOfflineShell(
  env: OfflineShellEnv = import.meta.env,
): Promise<ServiceWorkerRegistration | undefined> {
  if (!canRegisterOfflineShell(env)) return undefined
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined

  const base = env.BASE_URL
  const registration = await navigator.serviceWorker.register(`${base}sw.js`, { scope: base })

  const checkUpdate = () => {
    if (document.hidden) return
    // Offline visibility: update() rejects — не оставляем unhandled rejection.
    void registration.update().catch(() => undefined)
  }
  document.addEventListener('visibilitychange', checkUpdate)

  return registration
}

/** Удаляет Cache Storage оболочки (имя `tiding-shell-*`) — для смены версии / ручной очистки. */
export async function clearOfflineShellCaches(): Promise<void> {
  if (typeof caches === 'undefined') return
  const keys = await caches.keys()
  await Promise.all(
    keys.filter((key) => key.startsWith('tiding-shell-')).map((key) => caches.delete(key)),
  )
}
