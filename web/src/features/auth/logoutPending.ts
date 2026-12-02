const STORAGE_KEY = 'tiding.logoutPending'

/** Ключ sessionStorage: незавершённый выход должен пережить перезагрузку вкладки. */
export const LOGOUT_PENDING_KEY = STORAGE_KEY

/** Число обозначает эпоху cookie. Старая отметка не подтверждает её владельца. */
export function readLogoutPending(): number | 'legacy' | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw === '1') return 'legacy'
    if (raw === null || !/^epoch:[0-9]+$/.test(raw)) return null
    const epoch = Number(raw.slice('epoch:'.length))
    return Number.isSafeInteger(epoch) ? epoch : null
  } catch {
    return null
  }
}

/** Ставит или снимает отметку до запроса, чтобы reload не восстановил сессию. */
export function writeLogoutPending(epoch: number | null): void {
  try {
    if (epoch === null) {
      sessionStorage.removeItem(STORAGE_KEY)
    } else {
      sessionStorage.setItem(STORAGE_KEY, `epoch:${epoch}`)
    }
  } catch {
    // sessionStorage может быть недоступен — выход всё равно уйдёт в этой вкладке.
  }
}
