import { describe, expect, it } from 'vitest'
import { compactConnectionNoticeLabel, connectionStatusLabel } from './connectionStatus'

describe('compactConnectionNoticeLabel', () => {
  it('uses the same copy for browser offline and online socket recovery', () => {
    expect(compactConnectionNoticeLabel('connected', false)).toBe('Нет соединения')
    expect(compactConnectionNoticeLabel('reconnecting', true)).toBe('Нет соединения')
    expect(compactConnectionNoticeLabel('disconnected', true)).toBe('Нет соединения')
  })

  it.each(['idle', 'connecting', 'connected', 'auth_failed', 'stopped'] as const)(
    'does not replace the online %s state',
    (transport) => {
      expect(compactConnectionNoticeLabel(transport, true)).toBeNull()
    },
  )
})

describe('connectionStatusLabel', () => {
  it('hides banner when connected', () => {
    expect(connectionStatusLabel('connected')).toBeNull()
  })

  it('explains reconnect and auth failure', () => {
    expect(connectionStatusLabel('reconnecting')).toMatch(/Переподключение/)
    expect(connectionStatusLabel('auth_failed')).toMatch(/Сессия/)
  })
})
