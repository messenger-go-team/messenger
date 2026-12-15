import type { MessageAttachment } from '@/api/attachments'

/** Keep the enclosing chat bubble and the attachment gallery in agreement. */
export function areMessageAttachmentsMedia(attachments?: readonly MessageAttachment[]): boolean {
  return Boolean(
    attachments?.length &&
    attachments.every(({ media_type }) => /^(?:image|video)\//i.test(media_type)),
  )
}

// Match the standard 10 MiB per-file upload limit while previews use original bytes.
export const MAX_AUTO_PREVIEW_BYTES = 10 * 1024 * 1024

export type RasterType = 'image/jpeg' | 'image/png' | 'image/webp'

export function attachmentRasterType(mediaType: string): RasterType | null {
  switch (mediaType.toLowerCase()) {
    case 'image/jpeg':
      return 'image/jpeg'
    case 'image/png':
      return 'image/png'
    case 'image/webp':
      return 'image/webp'
    default:
      return null
  }
}
