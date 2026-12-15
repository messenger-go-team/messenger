import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import { MAX_AUTO_PREVIEW_BYTES, type RasterType } from './mediaKind'
import { type AttachmentPreviewLoader, useAttachmentPhotoSource } from './useAttachmentPhotoSource'

interface PreviewProps {
  file: MessageAttachment
  mediaType: RasterType
  load: AttachmentPreviewLoader
  onOpen: (trigger: HTMLButtonElement, blob?: Blob) => void
}

function InlineAttachmentPhoto({ file, mediaType, load, onOpen }: PreviewProps) {
  const source = useAttachmentPhotoSource(file, mediaType, load)
  const [decoded, setDecoded] = useState<string>()
  const [failed, setFailed] = useState<string>()
  if (!source || failed === source.url) return null
  const ready = decoded === source.url
  return (
    <button
      type="button"
      className="attachment-preview-photo"
      aria-label={`Открыть фото: ${file.file_name}`}
      aria-haspopup="dialog"
      hidden={!ready}
      onClick={(event) => onOpen(event.currentTarget, source.blob)}
    >
      <img
        src={source.url}
        alt=""
        decoding="async"
        data-ready={ready || undefined}
        onLoad={() => setDecoded(source.url)}
        onError={() => setFailed(source.url)}
      />
    </button>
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

  function open(event: MouseEvent<HTMLButtonElement>) {
    props.onOpen(event.currentTarget)
  }

  return (
    <span
      ref={container}
      className="attachment-message-preview"
      data-manual={!automatic || undefined}
    >
      {automatic ? (
        visible && <InlineAttachmentPhoto {...props} />
      ) : visible || typeof IntersectionObserver === 'undefined' ? (
        <button
          type="button"
          className="attachment-preview-trigger"
          aria-haspopup="dialog"
          aria-label={`Показать фото: ${props.file.file_name}`}
          onClick={open}
        >
          Показать фото
        </button>
      ) : null}
    </span>
  )
}
