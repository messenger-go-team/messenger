import type { AttachmentLimits, AttachmentUpload, MessageAttachment } from '@/api/attachments'

export const mockAttachmentLimits: AttachmentLimits = {
  uploads_enabled: true,
  max_files_per_message: 3,
  max_file_bytes: 10 * 1024 ** 2,
  max_message_bytes: 30 * 1024 ** 2,
  allowed_media_types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain'],
}

interface MockAttachment {
  upload: AttachmentUpload
  chatId: string
  senderId: string
  attached: boolean
  bytes: ArrayBuffer
}

const uploads = new Map<string, MockAttachment>()

function isExpired(upload: AttachmentUpload): boolean {
  return Date.parse(upload.expires_at) <= Date.now()
}

export function registerMockAttachment(
  chatId: string,
  senderId: string,
  name: string,
  mediaType: string,
  bytes: ArrayBuffer,
): AttachmentUpload {
  for (const [id, entry] of uploads) {
    if (!entry.attached && isExpired(entry.upload)) uploads.delete(id)
  }
  const attachment: MessageAttachment = {
    id: crypto.randomUUID(),
    file_name: name,
    media_type: mediaType,
    size_bytes: bytes.byteLength,
  }
  const upload = {
    attachment,
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  }
  uploads.set(attachment.id, { upload, chatId, senderId, attached: false, bytes })
  return upload
}

/** Match an unused upload to the authenticated author of a new WS message. */
export function getMockAttachments(
  chatId: string,
  senderId: string,
  ids: readonly string[],
): MessageAttachment[] | null {
  if (new Set(ids).size !== ids.length || ids.length > mockAttachmentLimits.max_files_per_message) {
    return null
  }
  const ordered: MessageAttachment[] = []
  for (const id of ids) {
    const entry = uploads.get(id)
    if (
      !entry ||
      entry.chatId !== chatId ||
      entry.senderId !== senderId ||
      entry.attached ||
      isExpired(entry.upload)
    ) {
      return null
    }
    ordered.push({ ...entry.upload.attachment })
  }
  return ordered.reduce((size, item) => size + item.size_bytes, 0) <=
    mockAttachmentLimits.max_message_bytes
    ? ordered
    : null
}

export function markMockAttachmentsSent(ids: readonly string[]): void {
  for (const id of ids) {
    const entry = uploads.get(id)
    if (entry) entry.attached = true
  }
}

export function getMockSentAttachment(
  chatId: string,
  attachmentId: string,
): MockAttachment | undefined {
  const entry = uploads.get(attachmentId)
  return entry?.chatId === chatId && entry.attached ? entry : undefined
}

export function resetMockAttachments(): void {
  uploads.clear()
}
