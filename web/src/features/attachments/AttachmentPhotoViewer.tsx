import { ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react'
import { useRef, useState, type MouseEvent, type RefObject } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import { PhotoViewerDialog } from '@/features/photo-viewer/PhotoViewerDialog'
import {
  isTouchLayout,
  usePhotoViewerGestures,
} from '@/features/photo-viewer/usePhotoViewerGestures'
import { AttachmentPhotoSaveMenu } from './AttachmentPhotoSaveMenu'
import type { RasterType } from './mediaKind'
import { type AttachmentPreviewLoader, useAttachmentPhotoSource } from './useAttachmentPhotoSource'

/** object-fit: contain leaves clickable backdrop inside the element's box. */
function isOutsidePhoto(img: HTMLImageElement, x: number, y: number) {
  if (!img.naturalWidth || !img.naturalHeight || !img.dataset.ready) return false
  const rect = img.getBoundingClientRect()
  if (!rect.width || !rect.height) return false
  const scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight)
  const width = img.naturalWidth * scale
  const height = img.naturalHeight * scale
  const left = rect.left + (rect.width - width) / 2
  const top = rect.top + (rect.height - height) / 2
  return x < left || x > left + width || y < top || y > top + height
}

export interface ViewerPhoto {
  key: string
  file: MessageAttachment
  mediaType: RasterType
}

interface ViewerProps {
  photos: readonly ViewerPhoto[]
  caption?: string
  activeKey?: string
  trigger: RefObject<HTMLButtonElement | null>
  reuse?: Blob
  load: AttachmentPreviewLoader
  onMove: (key: string) => void
  onDecoded: (key: string, blob: Blob) => void
  onClose: () => void
  onDownload?: (file: MessageAttachment) => void
  downloadingIds?: ReadonlySet<string>
  errors?: ReadonlyMap<string, string>
}

function ViewerImage({
  photo,
  load,
  reuse,
  onMeasure,
  onDecoded,
  onRetry,
}: {
  photo: ViewerPhoto
  load: AttachmentPreviewLoader
  reuse?: Blob
  onMeasure: (ratio: number) => void
  onDecoded: (key: string, blob: Blob) => void
  onRetry: () => void
}) {
  const source = useAttachmentPhotoSource(photo.file, photo.mediaType, load, reuse)
  const [decoded, setDecoded] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const ready = Boolean(source && source.url === decoded)
  if (source === null || (source && source.url === failed)) {
    return (
      <div className="attachment-photo-status">
        <p role="status">Не удалось открыть фото</p>
        <button type="button" className="attachment-text-button" onClick={onRetry}>
          <RotateCcw aria-hidden="true" /> Повторить просмотр
        </button>
      </div>
    )
  }
  return (
    <>
      {!ready ? (
        <p className="attachment-photo-status" role="status">
          Загрузка фото…
        </p>
      ) : null}
      {source ? (
        <img
          src={source.url}
          alt={photo.file.file_name}
          draggable={false}
          decoding="async"
          data-ready={ready || undefined}
          onLoad={({ currentTarget }) => {
            const ratio = currentTarget.naturalWidth / currentTarget.naturalHeight
            if (Number.isFinite(ratio) && ratio > 0) onMeasure(ratio)
            onDecoded(photo.key, source.blob)
            setDecoded(source.url)
          }}
          onError={() => setFailed(source.url)}
        />
      ) : null}
    </>
  )
}

export function AttachmentPhotoViewer({
  photos,
  caption,
  activeKey,
  trigger,
  reuse,
  load,
  onMove,
  onDecoded,
  onClose,
  onDownload,
  downloadingIds,
  errors,
}: ViewerProps) {
  const index = photos.findIndex((photo) => photo.key === activeKey)
  const photo = photos[index]
  const backdropRef = useRef<HTMLDivElement>(null)
  const [retry, setRetry] = useState<{ key: string; attempt: number }>()
  // Keep the last measured window size while changing slides until the next
  // image is decoded. Nothing is retained after dismissal.
  const [imageRatio, setImageRatio] = useState<number>()
  const attempt = retry?.key === photo?.key ? retry?.attempt : undefined
  const [decodedPhoto, setDecodedPhoto] = useState<{ key: string; blob: Blob }>()
  const { touchBindings, shouldSuppressTap, reset } = usePhotoViewerGestures({
    onDismiss: close,
    onMove: move,
  })

  function close() {
    reset()
    setRetry(undefined)
    setImageRatio(undefined)
    setDecodedPhoto(undefined)
    onClose()
  }

  function move(step: -1 | 1) {
    const next = photos[index + step]
    if (index >= 0 && next) {
      setRetry(undefined)
      setDecodedPhoto(undefined)
      onMove(next.key)
    }
  }

  function tapEdge(event: MouseEvent<HTMLButtonElement>, step: -1 | 1) {
    if (!shouldSuppressTap(event)) move(step)
  }

  function clickFullscreenLetterbox(event: MouseEvent<HTMLDivElement>) {
    // Framed layouts dismiss on their real backdrop. Read its CSS visibility
    // so the narrow mouse-only fallback does not repeat the media queries.
    if (isTouchLayout() || event.button !== 0) return
    const backdrop = backdropRef.current
    if (backdrop && getComputedStyle(backdrop).display !== 'none') return
    const { target, currentTarget, clientX, clientY } = event
    if (
      target === currentTarget ||
      target === currentTarget.firstElementChild ||
      (target instanceof HTMLImageElement && isOutsidePhoto(target, clientX, clientY))
    ) {
      close()
    }
  }

  const downloading = photo && downloadingIds?.has(photo.file.id)
  const downloadError = photo && errors?.get(photo.file.id)
  const showCaption = Boolean(caption?.trim())
  return (
    <PhotoViewerDialog
      open={Boolean(photo)}
      title="Просмотр фото"
      trigger={trigger}
      onClose={close}
      ratio={imageRatio}
      backdropRef={backdropRef}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          move(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
      toolbar={
        photo ? (
          <>
            <span className="attachment-photo-count" aria-live="polite">
              {index + 1} из {photos.length}
            </span>
            {onDownload ? (
              <AttachmentPhotoSaveMenu
                key={photo.key}
                fileName={photo.file.file_name}
                original={decodedPhoto?.key === photo.key ? decodedPhoto?.blob : undefined}
                downloading={downloading}
                downloadError={downloadError}
                onDownload={() => onDownload(photo.file)}
              />
            ) : null}
          </>
        ) : null
      }
    >
      {photo ? (
        <>
          <div
            className="attachment-photo-stage"
            onClick={clickFullscreenLetterbox}
            {...touchBindings}
          >
            <div className="attachment-photo-image">
              <ViewerImage
                key={JSON.stringify([photo.key, attempt])}
                photo={photo}
                load={load}
                reuse={attempt ? undefined : reuse}
                onMeasure={setImageRatio}
                onDecoded={(key, blob) => {
                  setDecodedPhoto({ key, blob })
                  onDecoded(key, blob)
                }}
                onRetry={() => setRetry({ key: photo.key, attempt: (attempt ?? 0) + 1 })}
              />
            </div>
            {photos.length > 1 ? (
              <>
                <button
                  type="button"
                  className="attachment-action attachment-photo-previous"
                  aria-label="Предыдущее фото"
                  aria-disabled={index <= 0}
                  onClick={(event) => tapEdge(event, -1)}
                >
                  <ChevronLeft aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="attachment-action attachment-photo-next"
                  aria-label="Следующее фото"
                  aria-disabled={index >= photos.length - 1}
                  onClick={(event) => tapEdge(event, 1)}
                >
                  <ChevronRight aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
          {showCaption || downloadError ? (
            <footer className="attachment-photo-footer">
              {showCaption ? (
                <div
                  className="attachment-photo-caption"
                  role="region"
                  aria-label="Подпись к фото"
                  tabIndex={0}
                >
                  <p>{caption}</p>
                </div>
              ) : null}
              {downloadError ? (
                <p className="attachment-photo-download-error" role="status">
                  {downloadError}
                </p>
              ) : null}
            </footer>
          ) : null}
        </>
      ) : null}
    </PhotoViewerDialog>
  )
}
