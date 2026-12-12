import { getUserAvatar } from '@/api/auth'

/** Одновременных GET аватаров в списках — по контракту OpenAPI. */
const MAX_CONCURRENT = 4

type CacheEntry = { objectUrl: string }

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<string>>()
let activeFetches = 0
let cacheGeneration = 0
const waitQueue: Array<{
  generation: number
  resolve: () => void
  reject: (reason: unknown) => void
}> = []

/** Сброс кэша (logout / смена сессии): промисы отклоняются этим кодом. */
export class AvatarCacheClearedError extends Error {
  constructor() {
    super('Avatar cache cleared')
    this.name = 'AvatarCacheClearedError'
  }
}

function cacheKey(userId: string, version: string): string {
  return `${userId.toLowerCase()}:${version}`
}

function acquireSlot(generation: number): Promise<void> {
  if (generation !== cacheGeneration) {
    return Promise.reject(new AvatarCacheClearedError())
  }
  if (activeFetches < MAX_CONCURRENT) {
    activeFetches += 1
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    waitQueue.push({ generation, resolve, reject })
  })
}

function releaseSlot(): void {
  activeFetches = Math.max(0, activeFetches - 1)
  while (waitQueue.length > 0) {
    const next = waitQueue.shift()
    if (!next) return
    if (next.generation !== cacheGeneration) {
      next.reject(new AvatarCacheClearedError())
      continue
    }
    activeFetches += 1
    next.resolve()
    return
  }
}

function assertGeneration(generation: number): void {
  if (generation !== cacheGeneration) {
    throw new AvatarCacheClearedError()
  }
}

/** Отзывает все blob URL сессии и инвалидирует in-flight / очередь поколением. */
export function clearAvatarCache(): void {
  cacheGeneration += 1
  for (const entry of cache.values()) {
    URL.revokeObjectURL(entry.objectUrl)
  }
  cache.clear()
  inflight.clear()
  const pending = waitQueue.splice(0, waitQueue.length)
  for (const waiter of pending) {
    waiter.reject(new AvatarCacheClearedError())
  }
  // activeFetches не обнуляем: текущие GET сами вызовут releaseSlot и не раздуют лимит.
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
 * При ошибке fetch или сбросе сессии промис отклоняется — UI показывает инициалы.
 */
export async function getAvatarObjectUrl(
  userId: string,
  version: string,
  accessToken: string,
): Promise<string> {
  const generation = cacheGeneration
  const key = cacheKey(userId, version)
  const hit = cache.get(key)
  if (hit) return hit.objectUrl

  const pending = inflight.get(key)
  if (pending) return pending

  const run = async (): Promise<string> => {
    await acquireSlot(generation)
    try {
      assertGeneration(generation)
      const cached = cache.get(key)
      if (cached) return cached.objectUrl

      const { blob } = await getUserAvatar(userId, accessToken)
      // create → check generation: revoke late URL if logout cleared the cache mid-fetch.
      const objectUrl = URL.createObjectURL(blob)
      if (generation !== cacheGeneration) {
        URL.revokeObjectURL(objectUrl)
        throw new AvatarCacheClearedError()
      }
      cache.set(key, { objectUrl })
      return objectUrl
    } finally {
      releaseSlot()
      if (inflight.get(key) === promise) {
        inflight.delete(key)
      }
    }
  }
  const promise = run()

  inflight.set(key, promise)
  return promise
}

/** Только для тестов: сброс слотов concurrency и поколения. */
export function __avatarCacheTestReset(): void {
  cacheGeneration += 1
  for (const entry of cache.values()) {
    URL.revokeObjectURL(entry.objectUrl)
  }
  cache.clear()
  inflight.clear()
  const pending = waitQueue.splice(0, waitQueue.length)
  for (const waiter of pending) {
    waiter.reject(new AvatarCacheClearedError())
  }
  activeFetches = 0
}

/** Только для тестов: текущее поколение кэша. */
export function __avatarCacheTestGeneration(): number {
  return cacheGeneration
}
