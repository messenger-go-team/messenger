/**
 * Блокировка чтения ленты по паре userId + chatId.
 * Переживает размонтирование ChatThread, но не переносится на другого пользователя.
 */

const blockedKeys = new Set<string>()

function blockKey(userId: string, chatId: string): string {
  return `${userId}\u0000${chatId}`
}

export function isChatAccessBlocked(userId: string, chatId: string): boolean {
  return blockedKeys.has(blockKey(userId, chatId))
}

export function blockChatAccess(userId: string, chatId: string): void {
  blockedKeys.add(blockKey(userId, chatId))
}

export function unblockChatAccess(userId: string, chatId: string): void {
  blockedKeys.delete(blockKey(userId, chatId))
}

/** Сброс между тестами. */
export function resetChatAccessBlocks(): void {
  blockedKeys.clear()
}
