import type { Message } from '@/api/history'

/** Короткая строка для списка, поиска и напоминаний, а не тело сообщения. */
export function messagePreview({ body, attachments }: Pick<Message, 'body' | 'attachments'>) {
  const first = attachments?.[0]
  if (!first) return body

  const marker = attachments.length === 1 ? 'Файл' : `Файлы (${attachments.length})`
  if (body.trim()) return `${marker} · ${body}`
  return attachments.length === 1 ? `${marker} · ${first.file_name}` : marker
}
