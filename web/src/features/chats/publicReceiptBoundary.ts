import type { StoredMessage } from '@/ws'

/**
 * History proves the whole range through syncedCursor, including numeric gaps.
 * Beyond it, only an unbroken run of already received WS seq values is trusted.
 * A late message.new with a higher seq cannot make a gap safe.
 */
export function trustedReceiptEdge(
  base: number,
  syncedCursor: number,
  messages: readonly StoredMessage[],
  chatId: string,
): number {
  const known = new Set(
    messages.filter((message) => message.chat_id === chatId).map((message) => message.seq),
  )
  let edge = Math.max(base, syncedCursor)
  while (known.has(edge + 1)) edge += 1
  return edge
}

/**
 * Returns a public cursor only after every earlier incoming message since the
 * confirmed base is known. Read additionally requires each one to have been
 * visible in the active tab; own messages never advance a public read cursor.
 */
export function resolvePublicReceiptSeq({
  kind,
  base,
  syncedCursor,
  messages,
  chatId,
  currentUserId,
  visibleSeqs,
}: {
  kind: 'delivered' | 'read'
  base: number
  syncedCursor: number
  messages: readonly StoredMessage[]
  chatId: string
  currentUserId: string
  visibleSeqs: ReadonlySet<number>
}): number {
  const edge = trustedReceiptEdge(base, syncedCursor, messages, chatId)
  if (edge <= base) return 0

  const incoming = messages
    .filter(
      (message) =>
        message.chat_id === chatId &&
        message.sender_id !== currentUserId &&
        message.seq > base &&
        message.seq <= edge,
    )
    .sort((left, right) => left.seq - right.seq)

  let candidate = 0
  for (const message of incoming) {
    if (kind === 'read' && !visibleSeqs.has(message.seq)) break
    candidate = message.seq
  }
  return candidate
}
