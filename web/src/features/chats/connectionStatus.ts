import type { TransportState } from '@/ws'

/** One compact chat label for both disruptions; browser HTTP access is independent. */
export function compactConnectionNoticeLabel(
  transport: TransportState,
  browserOnline: boolean,
): string | null {
  return !browserOnline || transport === 'reconnecting' || transport === 'disconnected'
    ? 'Нет соединения'
    : null
}

/** Человекочитаемый статус соединения для баннера в окне чата. */
export function connectionStatusLabel(transport: TransportState): string | null {
  switch (transport) {
    case 'connected':
      return null
    case 'connecting':
      return 'Подключение…'
    case 'reconnecting':
      return 'Нет соединения. Переподключение…'
    case 'disconnected':
      return 'Соединение потеряно. Переподключение…'
    case 'auth_failed':
      return 'Сессия истекла. Войдите снова.'
    case 'stopped':
      return 'Соединение остановлено'
    case 'idle':
    default:
      return 'Подключение…'
  }
}
