import { useEffect, useRef, useState, type RefObject } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import type { AttachmentPreviewLoader } from './useAttachmentPhotoSource'
import { useAttachmentThumbnail } from './useAttachmentThumbnail'

interface PreviewProps {
  file: MessageAttachment
  loadThumbnail: AttachmentPreviewLoader
  scrollRoot?: RefObject<HTMLElement | null>
  onOpen: (trigger: HTMLButtonElement) => void
}

export function AttachmentMessagePreview({
  file,
  loadThumbnail,
  scrollRoot,
  onOpen,
}: PreviewProps) {
  const hasThumbnail = file.has_thumbnail === true
  const container = useRef<HTMLSpanElement>(null)
  const [visit, setVisit] = useState<{ near: true } | null>(null)
  const url = useAttachmentThumbnail(file, loadThumbnail, hasThumbnail ? visit : null)
  const [decoded, setDecoded] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const ready = Boolean(url && decoded === url && failed !== url)

  useEffect(() => {
    if (!hasThumbnail || !container.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) =>
        setVisit((previous) =>
          entries.at(-1)?.isIntersecting ? (previous ?? { near: true }) : null,
        ),
      { root: scrollRoot?.current ?? null, rootMargin: '96px 0px' },
    )
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [hasThumbnail, scrollRoot])

  // Keep the same button through loading and decoding so the viewer can restore focus to it.
  return (
    <span ref={container} className="attachment-message-preview" data-manual={!ready || undefined}>
      <button
        type="button"
        className={ready ? 'attachment-preview-photo' : 'attachment-preview-trigger'}
        aria-label={`${ready ? 'Открыть' : 'Показать'} фото: ${file.file_name}`}
        aria-haspopup="dialog"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        {!ready && 'Показать фото'}
        {url && failed !== url ? (
          <img
            src={url}
            alt=""
            decoding="async"
            data-ready={ready || undefined}
            onLoad={() => setDecoded(url)}
            onError={() => setFailed(url)}
          />
        ) : null}
      </button>
    </span>
  )
}
