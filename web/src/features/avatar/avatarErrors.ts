import { ApiError } from '@/api/client'

/** Русский текст ошибки загрузки аватара для role=alert. */
export function messageFromAvatarError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'payload_too_large':
        return 'Файл слишком большой. Максимум 2 МБ.'
      case 'unsupported_media_type':
        return 'Нужен JPEG или PNG.'
      case 'validation_error':
        return error.message.trim() || 'Не удалось обработать изображение.'
      case 'avatar_upload_busy':
        return 'Сервер занят загрузкой. Попробуйте чуть позже.'
      case 'network_error':
        return 'Нет соединения. Проверьте сеть и повторите.'
      default:
        return error.message.trim() || 'Не удалось загрузить фото. Попробуйте ещё раз.'
    }
  }

  return 'Не удалось загрузить фото. Попробуйте ещё раз.'
}
