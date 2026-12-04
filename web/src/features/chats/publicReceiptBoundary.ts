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
 * A regular latest page can anchor cumulative read without fetching its prefix.
 * A context window keeps the stricter rule: all incoming messages through the
 * candidate must have been shown. Delivery always uses the confirmed range.
 */
export function resolvePublicReceiptSeq({
  kind,
  base,
  syncedCursor,
  messages,
  chatId,
  currentUserId,
  visibleSeqs,
  latestPageEnd = null,
}: {
  kind: 'delivered' | 'read'
  base: number
  syncedCursor: number
  messages: readonly StoredMessage[]
  chatId: string
  currentUserId: string
  visibleSeqs: ReadonlySet<number>
  latestPageEnd?: number | null
}): number {
  const cumulativeRead = kind === 'read' && latestPageEnd !== null
  const knownEdge = cumulativeRead ? Math.max(syncedCursor, latestPageEnd) : syncedCursor
  const edge = trustedReceiptEdge(base, knownEdge, messages, chatId)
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
    if (kind === 'read' && !visibleSeqs.has(message.seq)) {
      if (!cumulativeRead) break
      continue
    }
    candidate = message.seq
  }
  return candidate
}
