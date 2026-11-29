import { ApiError, isNetworkError } from '@/api/client'

/** Человекочитаемое сообщение для ошибок загрузки списков/экранов (#47). */
export function loadErrorMessage(error: unknown, fallback: string): string {
  if (isNetworkError(error)) {
    return 'Нет соединения. Проверьте сеть и повторите.'
  }
  if (error instanceof ApiError && error.status === 401) {
    return 'Сессия истекла. Войдите снова.'
  }
  return fallback
}
