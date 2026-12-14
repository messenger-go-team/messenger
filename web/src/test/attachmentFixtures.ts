import type { MessageAttachment } from '@/api/attachments'

export const reportAttachment: MessageAttachment = {
  id: '70000000-0000-4000-8000-000000000002',
  file_name: 'отчёт.pdf',
  media_type: 'application/pdf',
  size_bytes: 4096,
}

export const imageAttachment: MessageAttachment = {
  id: '70000000-0000-4000-8000-000000000001',
  file_name: 'скрин.png',
  media_type: 'image/png',
  size_bytes: 2048,
}
