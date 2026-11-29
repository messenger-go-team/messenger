/** Глобальный колбэк на HTTP 401 из `apiRequest` (регистрирует AuthProvider). */
type UnauthorizedHandler = () => void

let handler: UnauthorizedHandler | null = null

/** Подписывает обработчик 401; `null` снимает. */
export function setApiUnauthorizedHandler(next: UnauthorizedHandler | null): void {
  handler = next
}

/** Вызывается из `apiRequest` при ответе 401 — без импорта features → api. */
export function notifyApiUnauthorized(): void {
  handler?.()
}
