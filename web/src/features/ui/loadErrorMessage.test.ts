import { expect, it } from 'vitest'
import { ApiError } from '@/api/client'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'

it('maps network ApiError to offline copy', () => {
  expect(loadErrorMessage(new ApiError(0, 'network_error', 'Failed to fetch'), 'fallback')).toBe(
    'Нет соединения. Проверьте сеть и повторите.',
  )
})

it('keeps fallback for 401 and other errors (session banner is separate)', () => {
  expect(loadErrorMessage(new ApiError(401, 'unauthorized', 'x'), 'Не удалось загрузить')).toBe(
    'Не удалось загрузить',
  )
  expect(loadErrorMessage(new ApiError(503, 'unavailable', 'x'), 'Не удалось загрузить')).toBe(
    'Не удалось загрузить',
  )
  expect(loadErrorMessage(new Error('boom'), 'Не удалось загрузить')).toBe('Не удалось загрузить')
})
