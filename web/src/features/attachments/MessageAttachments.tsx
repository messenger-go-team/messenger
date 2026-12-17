import { Download, File, Image, LoaderCircle, RotateCcw, Video } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { formatAttachmentSize, type MessageAttachment } from '@/api/attachments'
import { AttachmentMessagePreview } from './AttachmentMessagePreview'
import { AttachmentPhotoViewer, type ViewerPhoto } from './AttachmentPhotoViewer'
import type { AttachmentPreviewLoader } from './useAttachmentPhotoSource'
import { areMessageAttachmentsMedia, attachmentRasterType, MAX_PREVIEW_BYTES } from './mediaKind'
import './attachments.css'

const MAX_RETAINED_VIEWER_PHOTOS = 3

interface MessageAttachmentsProps {
  attachments?: readonly MessageAttachment[]
  caption?: string
  mine?: boolean
  sendFailed?: boolean
  scrollRoot?: RefObject<HTMLElement | null>
  preview?: { key: string; load: AttachmentPreviewLoader; loadThumbnail: AttachmentPreviewLoader }
  onDownload?: (file: MessageAttachment) => void
  downloadingIds?: ReadonlySet<string>
  errors?: ReadonlyMap<string, string>
}

/** Render the same attachment cards for History and WebSocket messages. */
export function MessageAttachments(props: MessageAttachmentsProps) {
  // Reset the viewer and all tile URLs when chat membership/session scope changes.
  return <MessageAttachmentCards key={props.preview?.key ?? null} {...props} />
}

function MessageAttachmentCards({
  attachments,
  caption,
  mine,
  sendFailed,
  preview,
  scrollRoot,
  onDownload,
  downloadingIds,
  errors,
}: MessageAttachmentsProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [selected, setSelected] = useState<{ key: string; reuse?: Blob }>()
  // This component is keyed by the authenticated chat scope. Hold only decoded
  // gallery photos for one open viewer, never their short-lived object URLs.
  const openedPhotos = useRef(new Map<string, Blob>())
  const photos: ViewerPhoto[] =
    preview && attachments
      ? attachments.flatMap((file) => {
          const mediaType = attachmentRasterType(file.media_type)
          return mediaType && file.size_bytes > 0 && file.size_bytes <= MAX_PREVIEW_BYTES
            ? [{ key: JSON.stringify([file.id, mediaType, file.size_bytes]), file, mediaType }]
            : []
        })
      : []
  const viewerOpen = photos.some((photo) => photo.key === selected?.key)
  useEffect(() => {
    if (!viewerOpen) return
    const sessionPhotos = openedPhotos.current
    return () => sessionPhotos.clear()
  }, [viewerOpen])
  if (!attachments?.length) return null

  const byID = new Map(photos.map((photo) => [photo.file.id, photo]))
  const allMedia = areMessageAttachmentsMedia(attachments)
  const cards = (
    <ul
      className={allMedia ? 'attachment-message attachment-message-media' : 'attachment-message'}
      aria-label="Вложения к сообщению"
      data-count={attachments.length}
      data-mine={mine || undefined}
    >
      {attachments.map((file) => {
        const { id, file_name, media_type, size_bytes } = file
        const photo = byID.get(id)
        const isPhotoTile = allMedia && attachmentRasterType(media_type) !== null
        const busy = downloadingIds?.has(id)
        const error = errors?.get(id)
        const TypeIcon = /^image\//i.test(media_type)
          ? Image
          : /^video\//i.test(media_type)
            ? Video
            : File
        const DownloadIcon = busy ? LoaderCircle : error ? RotateCcw : Download
        return (
          <li
            key={id}
            className="attachment-message-item"
            // A failed send is atomic; the server does not identify a specific failed photo.
            data-failed={(sendFailed || Boolean(error)) && allMedia ? true : undefined}
          >
            <div className="attachment-message-content" data-preview={Boolean(photo) || undefined}>
              {preview && photo ? (
                <AttachmentMessagePreview
                  key={photo.key}
                  file={file}
                  loadThumbnail={preview.loadThumbnail}
                  scrollRoot={scrollRoot}
                  onOpen={(button) => {
                    trigger.current = button
                    openedPhotos.current.clear()
                    setSelected({ key: photo.key })
                  }}
                />
              ) : null}
              <span className="attachment-file-glyph" aria-hidden="true">
                <TypeIcon />
              </span>
              {!isPhotoTile ? (
                <div className="attachment-file-description">
                  <p className="attachment-file-name" title={file_name}>
                    {file_name}
                  </p>
                  <div className="attachment-message-meta">
                    {!allMedia && onDownload ? (
                      <button
                        type="button"
                        className="attachment-download-link"
                        aria-label={`${error ? 'Повторить скачивание' : 'Скачать'}: ${file_name}`}
                        disabled={busy}
                        onClick={() => onDownload(file)}
                      >
                        {busy ? 'Скачивание…' : error ? 'Повторить' : 'Скачать'}
                      </button>
                    ) : null}
                    <p className="attachment-file-meta">
                      {formatAttachmentSize(size_bytes)}
                      {allMedia && busy ? ' · Скачивание…' : null}
                    </p>
                  </div>
                </div>
              ) : null}
              {allMedia && onDownload ? (
                <button
                  type="button"
                  className="attachment-action attachment-download"
                  aria-label={`${busy ? 'Скачивание…' : error ? 'Повторить скачивание' : 'Скачать'}: ${file_name}`}
                  title={error ? 'Повторить скачивание' : 'Скачать'}
                  disabled={busy}
                  onClick={() => onDownload(file)}
                >
                  <DownloadIcon aria-hidden="true" className={busy ? 'attachment-spinner' : ''} />
                </button>
              ) : null}
            </div>
            {error ? (
              <p role="status" className="attachment-item-error">
                {error}
              </p>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
  return (
    <>
      {cards}
      {preview && photos.length ? (
        <AttachmentPhotoViewer
          photos={photos}
          caption={caption}
          activeKey={selected?.key}
          trigger={trigger}
          reuse={selected?.reuse}
          load={preview.load}
          onMove={(key) => setSelected({ key, reuse: openedPhotos.current.get(key) })}
          onDecoded={(key, blob) => {
            const sessionPhotos = openedPhotos.current
            if (sessionPhotos.has(key) || sessionPhotos.size < MAX_RETAINED_VIEWER_PHOTOS) {
              sessionPhotos.set(key, blob)
            }
          }}
          onClose={() => {
            openedPhotos.current.clear()
            setSelected(undefined)
          }}
          onDownload={onDownload}
          downloadingIds={downloadingIds}
          errors={errors}
        />
      ) : null}
    </>
  )
}
