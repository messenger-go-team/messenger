import type { StoredMessage } from '@/ws'

/**
 * History confirms the range through syncedCursor or the end of a latest page.
 * Above that edge, only a contiguous run of received messages is trusted.
 * Before reaching the latest page from context, an unseen incoming blocks read.
 */
export function resolvePublicReadSeq({
  base,
  syncedCursor,
  history,
  messages,
  chatId,
  currentUserId,
  visibleSeqs,
  latestPageEnd,
}: {
  base: number
  syncedCursor: number
  history: readonly StoredMessage[]
  messages: readonly StoredMessage[]
  chatId: string
  currentUserId: string
  visibleSeqs: ReadonlySet<number>
  latestPageEnd: number | null
}): number {
  // History may already have merged the rendered REST page into the WS store.
  const senderBySeq = new Map<number, string>()
  for (const source of [history, messages]) {
    for (const message of source) {
      if (message.chat_id === chatId && message.seq > base) {
        senderBySeq.set(message.seq, message.sender_id)
      }
    }
  }

  let edge = Math.max(base, syncedCursor, latestPageEnd ?? 0)
  while (senderBySeq.has(edge + 1)) edge += 1

  if (latestPageEnd === null) {
    for (const [seq, senderId] of senderBySeq) {
      if (seq <= edge && senderId !== currentUserId && !visibleSeqs.has(seq)) {
        edge = seq - 1
      }
    }
  }

  let candidate = 0
  for (const seq of visibleSeqs) {
    const senderId = senderBySeq.get(seq)
    if (seq <= edge && senderId !== undefined && senderId !== currentUserId) {
      candidate = Math.max(candidate, seq)
    }
  }
  return candidate
}
