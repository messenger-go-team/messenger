import { saveAndroidAttachment } from '@/android/native'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  type AttachmentScope,
  type MessageAttachment,
  attachmentErrorMessage,
  attachmentScopeKey,
  downloadAttachment,
  isAttachmentChatDenial,
  requestForAttachmentSession,
  validAttachmentFileName,
} from '@/api/attachments'

interface DownloadView {
  scope: string | null
  downloadingIds: ReadonlySet<string>
  errors: ReadonlyMap<string, string>
}

interface DownloadRun {
  scope: string
  controllers: Map<string, AbortController>
  urls: Map<string, ReturnType<typeof setTimeout>>
  errors: Map<string, string>
}

function emptyDownload(scope: string | null): DownloadView {
  return { scope, downloadingIds: new Set(), errors: new Map() }
}

export function useAttachmentDownload(scope: AttachmentScope, onChatDenied?: () => void) {
  const key = attachmentScopeKey(scope)
  const currentRun = useRef<DownloadRun | null>(null)
  const accessToken = useRef(scope.accessToken)
  const [snapshot, setSnapshot] = useState(() => emptyDownload(key))
  const view = snapshot.scope === key ? snapshot : emptyDownload(key)
  if (view !== snapshot) setSnapshot(view)

  useLayoutEffect(() => {
    accessToken.current = scope.accessToken
  }, [scope.accessToken])

  useLayoutEffect(() => {
    if (key === null) return
    const run: DownloadRun = {
      scope: key,
      controllers: new Map(),
      urls: new Map(),
      errors: new Map(),
    }
    currentRun.current = run
    return () => {
      currentRun.current = null
      for (const controller of run.controllers.values()) controller.abort()
      for (const [url, timer] of run.urls) {
        clearTimeout(timer)
        URL.revokeObjectURL(url)
      }
      run.urls.clear()
    }
  }, [key])

  function publish(run: DownloadRun) {
    if (currentRun.current !== run) return
    setSnapshot({
      scope: run.scope,
      downloadingIds: new Set(run.controllers.keys()),
      errors: new Map(run.errors),
    })
  }

  async function download(file: MessageAttachment): Promise<void> {
    const run = currentRun.current
    const token = accessToken.current
    if (!run || run.scope !== key || !token || run.controllers.has(file.id)) return
    const controller = new AbortController()
    const current = () => currentRun.current === run && run.controllers.get(file.id) === controller
    run.controllers.set(file.id, controller)
    run.errors.delete(file.id)
    publish(run)
    try {
      const { blob } = await requestForAttachmentSession(
        token,
        scope.coordinatorEpoch,
        controller.signal,
        current,
        (jwt) => downloadAttachment(scope.chatId, file.id, jwt, controller.signal),
      )
      if (!current()) return
      const name = validAttachmentFileName(file.file_name) ? file.file_name : 'Вложение'
      if (import.meta.env.MODE === 'android') {
        await saveAndroidAttachment(blob, name, file.media_type, controller.signal)
        return
      }
      const url = URL.createObjectURL(blob)
      // Give the browser a turn to claim the download before revoking its URL.
      run.urls.set(
        url,
        setTimeout(() => {
          URL.revokeObjectURL(url)
          run.urls.delete(url)
        }, 1000),
      )
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.append(link)
      try {
        link.click()
      } finally {
        link.remove()
      }
    } catch (error) {
      if (current()) {
        if (isAttachmentChatDenial(error)) onChatDenied?.()
        else run.errors.set(file.id, attachmentErrorMessage(error, 'download'))
      }
    } finally {
      if (current()) {
        run.controllers.delete(file.id)
        publish(run)
      }
    }
  }

  return { download, downloadingIds: view.downloadingIds, errors: view.errors }
}
