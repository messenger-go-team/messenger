import { expect, it } from 'vitest'
import { ApiError } from '@/api/client'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'

it('maps network ApiError to offline copy', () => {
  expect(loadErrorMessage(new ApiError(0, 'network_error', 'Failed to fetch'), 'fallback')).toBe(
    'Нет соединения. Проверьте сеть и повторите.',
  )
})

it('maps 401 to session copy', () => {
  expect(loadErrorMessage(new ApiError(401, 'unauthorized', 'x'), 'fallback')).toBe(
    'Сессия истекла. Войдите снова.',
  )
})

it('keeps fallback for other errors', () => {
  expect(loadErrorMessage(new ApiError(503, 'unavailable', 'x'), 'Не удалось загрузить')).toBe(
    'Не удалось загрузить',
  )
  expect(loadErrorMessage(new Error('boom'), 'Не удалось загрузить')).toBe('Не удалось загрузить')
})
