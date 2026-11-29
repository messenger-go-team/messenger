import { afterEach, expect, it } from 'vitest'
import { consumeSessionExpired, markSessionExpired } from '@/features/auth/sessionEnded'

afterEach(() => {
  sessionStorage.clear()
})

it('marks and consumes session expired once', () => {
  expect(consumeSessionExpired()).toBe(false)
  markSessionExpired()
  expect(consumeSessionExpired()).toBe(true)
  expect(consumeSessionExpired()).toBe(false)
})
