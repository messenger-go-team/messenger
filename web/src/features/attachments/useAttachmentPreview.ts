import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  type AttachmentScope,
  attachmentScopeKey,
  downloadAttachment,
  isAttachmentChatDenial,
  requestForAttachmentSession,
} from '@/api/attachments'
import { MAX_AUTO_PREVIEW_BYTES } from './mediaKind'

// Keep at most 6 MiB of originals in memory for the active chat (12 × 512 KiB).
const MAX_CACHED_PREVIEWS = 12

interface PreviewSession {
  key: string
  controller: AbortController
  blobs: Map<string, Blob>
  pending: Map<string, Promise<Blob>>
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
      blobs: new Map(),
      pending: new Map(),
    }
    session.current = run
    return () => {
      session.current = null
      run.controller.abort()
      run.blobs.clear()
      run.pending.clear()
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

      const cached = run.blobs.get(id)
      if (cached) {
        run.blobs.delete(id)
        run.blobs.set(id, cached)
        return cached
      }

      const ongoing = run.pending.get(id)
      if (ongoing) return ongoing

      // Scrolling only releases the tile URL. Let a started request finish once for this chat.
      const signal = run.controller.signal
      const isCurrent = () => session.current === run && !signal.aborted
      const pending = requestForAttachmentSession(
        token,
        coordinatorEpoch,
        signal,
        isCurrent,
        (jwt) => downloadAttachment(chatId, id, jwt, signal),
      )
        .then(({ blob }) => {
          if (!isCurrent()) throw unavailable()
          if (blob.size > MAX_AUTO_PREVIEW_BYTES) throw new Error('Attachment preview is too large')
          run.blobs.set(id, blob)
          if (run.blobs.size > MAX_CACHED_PREVIEWS) {
            const oldest = run.blobs.keys().next()
            if (!oldest.done) run.blobs.delete(oldest.value)
          }
          return blob
        })
        .catch((error: unknown) => {
          if (isCurrent() && isAttachmentChatDenial(error)) {
            run.controller.abort()
            run.blobs.clear()
            run.pending.clear()
            onChatDenied?.()
          }
          throw error
        })
        .finally(() => run.pending.delete(id))
      run.pending.set(id, pending)
      return pending
    },
    [chatId, coordinatorEpoch, key, onChatDenied],
  )

  return key ? { key, load } : undefined
}
