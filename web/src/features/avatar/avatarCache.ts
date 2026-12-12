import { getUserAvatar } from '@/api/auth'

/** Одновременных GET аватаров в списках — по контракту OpenAPI. */
const MAX_CONCURRENT = 4

type CacheEntry = { objectUrl: string }

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<string>>()
let activeFetches = 0
const waitQueue: Array<() => void> = []

function cacheKey(userId: string, version: string): string {
  return `${userId.toLowerCase()}:${version}`
}

function acquireSlot(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT) {
    activeFetches += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeFetches += 1
      resolve()
    })
  })
}

function releaseSlot(): void {
  activeFetches = Math.max(0, activeFetches - 1)
  const next = waitQueue.shift()
  if (next) next()
}

/** Отзывает все blob URL сессии (logout / смена аккаунта). */
export function clearAvatarCache(): void {
  for (const entry of cache.values()) {
    URL.revokeObjectURL(entry.objectUrl)
  }
  cache.clear()
  inflight.clear()
  waitQueue.length = 0
  activeFetches = 0
}

/** Удаляет все кэшированные версии аватара пользователя (после замены фото). */
export function invalidateAvatarCache(userId: string): void {
  const prefix = `${userId.toLowerCase()}:`
  for (const [key, entry] of cache) {
    if (key.startsWith(prefix)) {
      URL.revokeObjectURL(entry.objectUrl)
      cache.delete(key)
    }
  }
  for (const key of [...inflight.keys()]) {
    if (key.startsWith(prefix)) inflight.delete(key)
  }
}

/**
 * Возвращает object URL для аватара; переиспользует in-memory кэш и in-flight промисы.
 * При ошибке fetch промис отклоняется — UI показывает инициалы.
 */
export async function getAvatarObjectUrl(
  userId: string,
  version: string,
  accessToken: string,
): Promise<string> {
  const key = cacheKey(userId, version)
  const hit = cache.get(key)
  if (hit) return hit.objectUrl

  const pending = inflight.get(key)
  if (pending) return pending

  const promise = (async () => {
    await acquireSlot()
    try {
      const cached = cache.get(key)
      if (cached) return cached.objectUrl

      const { blob } = await getUserAvatar(userId, accessToken)
      const objectUrl = URL.createObjectURL(blob)
      cache.set(key, { objectUrl })
      return objectUrl
    } finally {
      releaseSlot()
      inflight.delete(key)
    }
  })()

  inflight.set(key, promise)
  return promise
}

/** Только для тестов: сброс слотов concurrency. */
export function __avatarCacheTestReset(): void {
  clearAvatarCache()
}
