/**
 * Блокировка чтения ленты в рамках авторизованной сессии (userId + coordinatorEpoch + chatId).
 * Переживает размонтирование ChatThread и навигацию; не переносится на другую сессию/пользователя.
 */

export interface ChatAccessSnapshot {
  blocked: boolean
  /** Увеличивается при каждом полученном 403/404 отказа, даже если чат уже заблокирован. */
  denialGeneration: number
}

const EMPTY_SNAPSHOT: ChatAccessSnapshot = { blocked: false, denialGeneration: 0 }

const entries = new Map<string, ChatAccessSnapshot>()
const listeners = new Set<() => void>()

function entryKey(userId: string, sessionEpoch: number, chatId: string): string {
  return `${userId}\u0000${sessionEpoch}\u0000${chatId}`
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function subscribeChatAccess(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getChatAccessSnapshot(
  userId: string,
  sessionEpoch: number,
  chatId: string,
): ChatAccessSnapshot {
  if (!userId) return EMPTY_SNAPSHOT
  return entries.get(entryKey(userId, sessionEpoch, chatId)) ?? EMPTY_SNAPSHOT
}

export function getChatDenialGeneration(
  userId: string,
  sessionEpoch: number,
  chatId: string,
): number {
  return getChatAccessSnapshot(userId, sessionEpoch, chatId).denialGeneration
}

/** Фиксирует отказ в доступе и будит подписчиков (в т.ч. уже открытый ChatThread). */
export function recordChatAccessDenial(
  userId: string,
  sessionEpoch: number,
  chatId: string,
): number {
  if (!userId) return 0
  const key = entryKey(userId, sessionEpoch, chatId)
  const prev = entries.get(key) ?? EMPTY_SNAPSHOT
  const next: ChatAccessSnapshot = {
    blocked: true,
    denialGeneration: prev.denialGeneration + 1,
  }
  entries.set(key, next)
  emit()
  return next.denialGeneration
}

/**
 * Снимает блокировку после успешного History/Context.
 * Вызывающий обязан убедиться, что запрос начат после последнего denialGeneration.
 */
export function clearChatAccessDenial(userId: string, sessionEpoch: number, chatId: string): void {
  if (!userId) return
  const key = entryKey(userId, sessionEpoch, chatId)
  const prev = entries.get(key)
  if (!prev?.blocked) return
  entries.set(key, { blocked: false, denialGeneration: prev.denialGeneration })
  emit()
}

/** Совместимость с тестами: epoch по умолчанию 0 (типичный AuthContext в Vitest). */
export function isChatAccessBlocked(userId: string, chatId: string, sessionEpoch = 0): boolean {
  return getChatAccessSnapshot(userId, sessionEpoch, chatId).blocked
}

/** Сброс между тестами. */
export function resetChatAccessBlocks(): void {
  if (entries.size === 0) return
  entries.clear()
  emit()
}
