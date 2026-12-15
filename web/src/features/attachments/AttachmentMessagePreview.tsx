import { useEffect, useRef, useState } from 'react'
import { type MessageAttachment } from '@/api/attachments'

import { MAX_AUTO_PREVIEW_BYTES, type RasterType } from './mediaKind'

export type AttachmentPreviewLoader = (id: string, signal: AbortSignal) => Promise<Blob>

// A long thread can expose many tiles at once. Do not fetch a screenful of originals in parallel.
const waiting = new Set<() => void>()
let inFlight = 0

async function previewSlot(signal: AbortSignal, load: () => Promise<Blob>): Promise<Blob | null> {
  if (signal.aborted) return null
  const acquired = await new Promise<boolean>((resolve) => {
    const ready = () => {
      waiting.delete(ready)
      signal.removeEventListener('abort', ready)
      const canStart = !signal.aborted
      if (canStart) inFlight += 1
      resolve(canStart)
    }
    if (inFlight < 3) ready()
    else {
      waiting.add(ready)
      signal.addEventListener('abort', ready, { once: true })
    }
  })
  if (!acquired) return null
  try {
    return signal.aborted ? null : await load()
  } finally {
    inFlight -= 1
    waiting.values().next().value?.()
  }
}

interface PreviewProps {
  file: MessageAttachment
  mediaType: RasterType
  load: AttachmentPreviewLoader
}

function VisibleAttachmentImage({
  file,
  mediaType,
  load,
  onResult,
}: PreviewProps & { onResult?: (status: 'ready' | 'failed') => void }) {
  const [url, setURL] = useState<string>()
  const [decoded, setDecoded] = useState(false)
  const { id, size_bytes: expectedSize } = file

  useEffect(() => {
    const controller = new AbortController()
    let objectURL: string | undefined
    void previewSlot(controller.signal, () => load(id, controller.signal))
      .then((blob) => {
        if (controller.signal.aborted) return
        if (!blob || blob.size !== expectedSize || blob.size === 0) {
          onResult?.('failed')
          return
        }
        // Downloads deliberately use octet-stream. Only use History's verified raster MIME
        // in an image element; don't change the endpoint's attachment response.
        objectURL = URL.createObjectURL(blob.slice(0, blob.size, mediaType))
        setURL(objectURL)
      })
      .catch(() => {
        if (!controller.signal.aborted) onResult?.('failed')
        // A preview is optional; the regular download controls stay available.
      })
    return () => {
      controller.abort()
      if (objectURL) URL.revokeObjectURL(objectURL)
    }
  }, [expectedSize, id, load, mediaType, onResult])

  return url ? (
    <img
      src={url}
      alt=""
      decoding="async"
      data-ready={decoded || undefined}
      onLoad={() => {
        setDecoded(true)
        onResult?.('ready')
      }}
      onError={() => {
        setURL(undefined)
        onResult?.('failed')
      }}
    />
  ) : null
}

function ManualAttachmentImage(props: PreviewProps) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const label =
    status === 'loading'
      ? 'Загрузка фото…'
      : status === 'failed'
        ? 'Повторить просмотр'
        : 'Показать фото'

  return (
    <>
      {status === 'loading' || status === 'ready' ? (
        <VisibleAttachmentImage {...props} onResult={setStatus} />
      ) : null}
      {status !== 'ready' ? (
        <button
          type="button"
          className="attachment-preview-trigger"
          disabled={status === 'loading'}
          aria-label={`${label}: ${props.file.file_name}`}
          onClick={() => setStatus('loading')}
        >
          {label}
        </button>
      ) : null}
    </>
  )
}

export function AttachmentMessagePreview(props: PreviewProps) {
  const automatic = props.file.size_bytes <= MAX_AUTO_PREVIEW_BYTES
  const container = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!container.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.at(-1)?.isIntersecting ?? false),
      { rootMargin: '96px' },
    )
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [])

  return (
    <span
      ref={container}
      className="attachment-message-preview"
      data-manual={!automatic || undefined}
      aria-hidden={automatic || undefined}
    >
      {automatic ? (
        visible && <VisibleAttachmentImage {...props} />
      ) : visible || typeof IntersectionObserver === 'undefined' ? (
        <ManualAttachmentImage {...props} />
      ) : null}
    </span>
  )
}
