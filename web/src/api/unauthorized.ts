/**
 * Глобальный колбэк на HTTP 401 из защищённого `apiRequest`.
 * Передаёт Bearer-токен исходного запроса — Auth сверяет его с текущей сессией.
 */
type UnauthorizedHandler = (accessToken: string) => void

let handler: UnauthorizedHandler | null = null

/** Подписывает обработчик 401; `null` снимает. */
export function setApiUnauthorizedHandler(next: UnauthorizedHandler | null): void {
  handler = next
}

/** Вызывается из `apiRequest` при 401 с Authorization — без импорта features → api. */
export function notifyApiUnauthorized(accessToken: string): void {
  if (!accessToken) return
  handler?.(accessToken)
}
