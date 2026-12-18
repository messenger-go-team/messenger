import { isNetworkError } from '@/api/client'

export const LOAD_NETWORK_ERROR = 'Нет соединения. Проверьте сеть и повторите.'

/**
 * Человекочитаемое сообщение для ошибок загрузки списков/экранов (#47).
 * 401 не маскируем под «сессия истекла»: refresh может ещё восстановить доступ.
 */
export function loadErrorMessage(error: unknown, fallback: string): string {
  if (isNetworkError(error)) {
    return LOAD_NETWORK_ERROR
  }
  return fallback
}
