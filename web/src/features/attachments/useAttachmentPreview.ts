import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  type AttachmentScope,
  attachmentScopeKey,
  downloadAttachment,
  isAttachmentChatDenial,
  requestForAttachmentSession,
} from '@/api/attachments'
import { MAX_AUTO_PREVIEW_BYTES } from './mediaKind'

interface PreviewSession {
  key: string
  controller: AbortController
}

function unavailable() {
  return new DOMException('Attachment preview is no longer in scope', 'AbortError')
}

export function useAttachmentPreview(scope: AttachmentScope, onChatDenied?: () => void) {
  const { accessToken, chatId, coordinatorEpoch } = scope
  const key = attachmentScopeKey(scope)
  const session = useRef<PreviewSession | null>(null)
  const tokenRef = useRef(accessToken)

  useLayoutEffect(() => {
    tokenRef.current = accessToken
  }, [accessToken])

  useLayoutEffect(() => {
    if (!key) return
    const run: PreviewSession = {
      key,
      controller: new AbortController(),
    }
    session.current = run
    return () => {
      session.current = null
      run.controller.abort()
    }
  }, [key])

  const load = useCallback(
    async (id: string, tileSignal: AbortSignal) => {
      const token = tokenRef.current
      const run = session.current
      if (
        !run ||
        run.key !== key ||
        !token ||
        tileSignal.aborted ||
        run.controller.signal.aborted
      ) {
        throw unavailable()
      }

      // History checks current membership on every request. Keep bytes only for this tile's
      // current display, and cancel the transfer if the tile leaves or the chat scope ends.
      const controller = new AbortController()
      const abort = () => controller.abort()
      const chatSignal = run.controller.signal
      const signal = controller.signal
      tileSignal.addEventListener('abort', abort, { once: true })
      chatSignal.addEventListener('abort', abort, { once: true })
      const isCurrent = () => session.current === run && !signal.aborted
      try {
        const { blob } = await requestForAttachmentSession(
          token,
          coordinatorEpoch,
          signal,
          isCurrent,
          (jwt) => downloadAttachment(chatId, id, jwt, signal),
        )
        if (blob.size > MAX_AUTO_PREVIEW_BYTES) throw new Error('Attachment preview is too large')
        return blob
      } catch (error: unknown) {
        if (isCurrent() && isAttachmentChatDenial(error)) {
          run.controller.abort()
          onChatDenied?.()
        }
        throw error
      } finally {
        tileSignal.removeEventListener('abort', abort)
        chatSignal.removeEventListener('abort', abort)
      }
    },
    [chatId, coordinatorEpoch, key, onChatDenied],
  )

  return key ? { key, load } : undefined
}
