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

async function unregisterIfSwRemoved(
  swUrl: string,
  registration: ServiceWorkerRegistration,
): Promise<boolean> {
  try {
    const res = await fetch(swUrl, { cache: 'no-store' })
    const contentType = res.headers.get('content-type') ?? ''
    const removed =
      res.status === 404 || res.status === 410 || (res.ok && !/javascript/i.test(contentType))
    if (!removed) return false
    await clearOfflineShellCaches()
    await registration.unregister()
    return true
  } catch {
    // Офлайн или сетевой сбой — оставляем SW и кеш оболочки нетронутыми.
    return false
  }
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
  const swUrl = `${base}sw.js`
  const registration = await navigator.serviceWorker.register(swUrl, { scope: base })

  const checkUpdate = () => {
    if (document.hidden) return
    // Offline visibility или откат на pre-SW релиз: при 404/HTML снимаем SW и чистим кеш.
    void registration.update().catch(async () => {
      if (await unregisterIfSwRemoved(swUrl, registration)) {
        document.removeEventListener('visibilitychange', checkUpdate)
      }
    })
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
