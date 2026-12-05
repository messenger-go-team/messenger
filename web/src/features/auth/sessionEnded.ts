const STORAGE_KEY = 'messenger:session-ended'

/** Помечает, что сессию сбросили из‑за 401 / истёкшего refresh (не logout). */
export function markSessionExpired(): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, '1')
  } catch {
    // private mode / отключённый storage — баннер на login просто не покажем
  }
}

export function hasSessionExpired(): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** Читает и сбрасывает флаг истекшей сессии (один показ на login). */
export function consumeSessionExpired(): boolean {
  try {
    const value = sessionStorage.getItem(STORAGE_KEY)
    if (value === null) return false
    sessionStorage.removeItem(STORAGE_KEY)
    return value === '1'
  } catch {
    return false
  }
}
