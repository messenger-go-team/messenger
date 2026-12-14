import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  type AttachmentScope,
  attachmentScopeKey,
  downloadAttachment,
  requestForAttachmentSession,
} from '@/api/attachments'

export function useAttachmentPreview(scope: AttachmentScope) {
  const { accessToken, chatId, coordinatorEpoch } = scope
  const key = attachmentScopeKey(scope)
  const current = useRef({ key, accessToken })

  useLayoutEffect(() => {
    current.current = { key, accessToken }
  }, [accessToken, key])

  const load = useCallback(
    async (id: string, signal: AbortSignal) => {
      const token = current.current.accessToken
      if (!key || !token || current.current.key !== key) {
        throw new DOMException('Attachment preview is no longer in scope', 'AbortError')
      }
      const { blob } = await requestForAttachmentSession(
        token,
        coordinatorEpoch,
        signal,
        () => current.current.key === key,
        (jwt) => downloadAttachment(chatId, id, jwt, signal),
      )
      return blob
    },
    [chatId, coordinatorEpoch, key],
  )

  return key ? { key, load } : undefined
}
