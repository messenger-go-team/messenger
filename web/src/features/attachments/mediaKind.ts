import type { MessageAttachment } from '@/api/attachments'

/** Keep the enclosing chat bubble and the attachment gallery in agreement. */
export function areMessageAttachmentsMedia(attachments?: readonly MessageAttachment[]): boolean {
  return Boolean(
    attachments?.length &&
    attachments.every(({ media_type }) => /^(?:image|video)\//i.test(media_type)),
  )
}
