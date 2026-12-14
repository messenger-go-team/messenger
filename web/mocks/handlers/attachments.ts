import { http, HttpResponse } from 'msw'
import { attachmentMediaType, validAttachmentFileName } from '@/api/attachments'
import {
  getMockSentAttachment,
  mockAttachmentLimits,
  registerMockAttachment,
} from '../data/attachments'
import { findHistoryChat, isChatMember } from '../data/history'
import { authenticateAccessToken } from '../lib/authentication'
import { normalizeUuid } from '../lib/validation'

const noStore = { 'Cache-Control': 'no-store' }

function error(status: number, code: string, message: string) {
  return HttpResponse.json({ code, message }, { status, headers: noStore })
}

export const attachmentHandlers = [
  http.get('/attachments/limits', async ({ request }) => {
    if (!(await authenticateAccessToken(request))) {
      return error(401, 'unauthorized', 'A valid access token is required')
    }
    return HttpResponse.json(mockAttachmentLimits, { headers: noStore })
  }),
  http.post('/chats/:chatId/attachments', async ({ request, params }) => {
    const userId = await authenticateAccessToken(request)
    if (!userId) return error(401, 'unauthorized', 'A valid access token is required')
    const chatId = normalizeUuid(params.chatId)
    if (!chatId) return error(422, 'validation_error', 'Invalid chat ID')
    if (!findHistoryChat(chatId)) return error(404, 'not_found', 'Chat not found')
    if (!isChatMember(chatId, userId)) {
      return error(403, 'chat_membership_required', 'Chat membership is required')
    }
    const data = await request.formData().catch(() => null)
    const file = data?.get('file')
    if (
      data?.getAll('file').length !== 1 ||
      [...data.keys()].length !== 1 ||
      !file ||
      typeof file === 'string' ||
      !file.size ||
      !validAttachmentFileName(file.name)
    ) {
      return error(422, 'invalid_attachment_upload', 'A single named file is required')
    }
    if (file.size > mockAttachmentLimits.max_file_bytes) {
      return error(413, 'attachment_too_large', 'Attachment exceeds the size limit')
    }
    // The test double handles extension and size. History also validates the bytes.
    const mediaType = attachmentMediaType(file.name)
    if (!mediaType || !mockAttachmentLimits.allowed_media_types.includes(mediaType)) {
      return error(415, 'unsupported_attachment_type', 'Unsupported attachment type')
    }
    const upload = registerMockAttachment(
      chatId,
      userId,
      file.name,
      mediaType,
      await file.arrayBuffer(),
    )
    return HttpResponse.json(upload, { status: 201, headers: noStore })
  }),
  http.get('/chats/:chatId/attachments/:attachmentId', async ({ request, params }) => {
    const userId = await authenticateAccessToken(request)
    if (!userId) return error(401, 'unauthorized', 'A valid access token is required')
    const chatId = normalizeUuid(params.chatId)
    const attachmentId = normalizeUuid(params.attachmentId)
    if (!chatId || !attachmentId) return error(422, 'invalid_attachment_path', 'Invalid path ID')
    const entry = isChatMember(chatId, userId) && getMockSentAttachment(chatId, attachmentId)
    if (!entry) return error(404, 'attachment_not_found', 'Attachment not found')
    return HttpResponse.arrayBuffer(entry.bytes.slice(0), {
      headers: {
        ...noStore,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename=file; filename*=UTF-8''${encodeURIComponent(entry.upload.attachment.file_name)}`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }),
]
