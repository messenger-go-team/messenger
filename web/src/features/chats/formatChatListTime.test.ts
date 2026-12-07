import { describe, expect, it } from 'vitest'
import { formatChatListTime, formatReminderDueLabel } from '@/features/chats/formatChatListTime'

describe('formatChatListTime', () => {
  it('formats same-day timestamps as HH:mm', () => {
    const now = new Date('2026-11-19T15:00:00')
    expect(formatChatListTime('2026-11-19T10:48:00', now)).toBe('10:48')
  })

  it('formats older days as dd.mm', () => {
    const now = new Date('2026-11-19T15:00:00')
    expect(formatChatListTime('2026-11-07T12:00:00', now)).toBe('07.11')
  })
})

describe('formatReminderDueLabel', () => {
  it('includes the year in reminder dates', () => {
    expect(formatReminderDueLabel('2026-11-24T14:00:00')).toBe('24.11.26 в 14:00')
    expect(formatReminderDueLabel('2028-01-03T23:42:00')).toBe('03.01.28 в 23:42')
  })
})
