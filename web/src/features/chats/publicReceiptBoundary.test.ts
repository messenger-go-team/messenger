import { describe, expect, it } from 'vitest'
import type { StoredMessage } from '@/ws'
import { resolvePublicReceiptSeq } from './publicReceiptBoundary'

const chatId = '20000000-0000-4000-8000-000000000001'
const me = '60000000-0000-4000-8000-000000000001'
const peer = '60000000-0000-4000-8000-000000000002'

function message(seq: number, senderId = peer): StoredMessage {
  return {
    id: `40000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: chatId,
    seq,
    sender_id: senderId,
    body: `message ${seq}`,
    created_at: '2026-11-08T12:00:00Z',
  }
}

function cursor(
  kind: 'delivered' | 'read',
  base: number,
  syncedCursor: number,
  messages: StoredMessage[],
  visible: number[] = [],
) {
  return resolvePublicReceiptSeq({
    kind,
    base,
    syncedCursor,
    messages,
    chatId,
    currentUserId: me,
    visibleSeqs: new Set(visible),
  })
}

describe('public receipt boundary', () => {
  it('does not jump from an unverified tail or a late WS message', () => {
    expect(cursor('delivered', 0, 0, [message(1000)])).toBe(0)
    expect(cursor('read', 0, 0, [message(1000)], [1000])).toBe(0)
    expect(cursor('delivered', 1, 1, [message(3)])).toBe(0)
  })

  it('allows History-proven numeric gaps but read needs every earlier incoming visible', () => {
    const messages = [message(1), message(3, me), message(5)]
    expect(cursor('delivered', 0, 5, messages)).toBe(5)
    expect(cursor('read', 0, 5, messages, [5])).toBe(0)
    expect(cursor('read', 0, 5, messages, [1, 5])).toBe(5)
  })

  it('extends a confirmed base across contiguous WS messages without promoting own messages', () => {
    const messages = [message(6, me), message(7), message(8, me)]
    expect(cursor('delivered', 5, 5, messages)).toBe(7)
    expect(cursor('read', 5, 5, messages, [7])).toBe(7)
    expect(cursor('read', 7, 7, [message(8, me)], [8])).toBe(0)
  })
})
