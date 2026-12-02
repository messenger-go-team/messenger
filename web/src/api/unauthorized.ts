import type { AccessTokenResponse } from '@/api/auth'

/**
 * Восстановление сессии после 401 для конкретного Bearer.
 * `null` — Auth не восстанавливал (токен уже не текущий / нет сессии); reject — refresh не удался.
 */
export type UnauthorizedRecovery = Promise<AccessTokenResponse | null>

/**
 * Глобальный колбэк на HTTP 401 из защищённого `apiRequest`.
 * Передаёт Bearer-токен исходного запроса — Auth сверяет его с текущей сессией.
 */
type UnauthorizedHandler = (accessToken: string) => UnauthorizedRecovery | void

type RecoveryEntry = {
  promise: UnauthorizedRecovery
  /** Отметка завершения; `null`, пока восстановление идёт. */
  settledAt: number | null
}

/** Settled-записи нужны только запросам, отправленным до их завершения. */
const MAX_SETTLED_RECOVERIES = 16

let handler: UnauthorizedHandler | null = null
let clock = 0
const recoveries = new Map<string, RecoveryEntry>()

/** Подписывает обработчик 401; `null` снимает. Восстановления прежнего обработчика забываются. */
export function setApiUnauthorizedHandler(next: UnauthorizedHandler | null): void {
  handler = next
  recoveries.clear()
}

/** Монотонная отметка отправки запроса: снимается до fetch и передаётся вместе с его 401. */
export function markUnauthorizedRequest(): number {
  clock += 1
  return clock
}

function pruneSettled() {
  let settled = 0
  for (const entry of recoveries.values()) if (entry.settledAt !== null) settled += 1
  for (const [token, entry] of recoveries) {
    if (settled <= MAX_SETTLED_RECOVERIES) return
    if (entry.settledAt === null) continue
    recoveries.delete(token)
    settled -= 1
  }
}

/**
 * Один результат восстановления на отклонённый Bearer.
 * Присоединяется к идущему восстановлению или к завершённому после отправки запроса
 * (`requestMark`): тот же JWT после такого refresh — ответ на этот 401, а не повод для второго POST.
 * Без `requestMark` 401 считается свежим — переиспользуется только идущее восстановление.
 */
export function notifyApiUnauthorized(
  accessToken: string,
  requestMark: number = markUnauthorizedRequest(),
): UnauthorizedRecovery {
  if (!accessToken) return Promise.resolve(null)
  const existing = recoveries.get(accessToken)
  if (existing && (existing.settledAt === null || existing.settledAt > requestMark)) {
    return existing.promise
  }
  const current = handler
  if (!current) return Promise.resolve(null)

  let started: UnauthorizedRecovery
  try {
    started = Promise.resolve(current(accessToken) ?? null)
  } catch (error) {
    started = Promise.reject(error)
  }
  const entry: RecoveryEntry = { promise: started, settledAt: null }
  const settle = () => {
    entry.settledAt = markUnauthorizedRequest()
    pruneSettled()
  }
  entry.promise = started.then(
    (session) => {
      settle()
      return session
    },
    (error: unknown) => {
      settle()
      throw error
    },
  )
  // Глобальный путь apiRequest результат не ждёт — отказ не должен стать unhandled.
  void entry.promise.catch(() => undefined)
  recoveries.delete(accessToken)
  recoveries.set(accessToken, entry)
  return entry.promise
}
