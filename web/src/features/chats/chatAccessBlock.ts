/** Блокировка чтения ленты по chatId: переживает размонтирование ChatThread. */

const blockedChatIds = new Set<string>()

export function isChatAccessBlocked(chatId: string): boolean {
  return blockedChatIds.has(chatId)
}

export function blockChatAccess(chatId: string): void {
  blockedChatIds.add(chatId)
}

export function unblockChatAccess(chatId: string): void {
  blockedChatIds.delete(chatId)
}

/** Сброс между тестами. */
export function resetChatAccessBlocks(): void {
  blockedChatIds.clear()
}
