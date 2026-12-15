import { Dialog } from '@base-ui/react/dialog'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  LoaderCircle,
  RotateCcw,
  X,
} from 'lucide-react'
import {
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
  type TouchEvent,
} from 'react'
import type { MessageAttachment } from '@/api/attachments'
import { useTwaBack } from '@/android/useTwaBack'
import type { RasterType } from './mediaKind'
import { type AttachmentPreviewLoader, useAttachmentPhotoSource } from './useAttachmentPhotoSource'

function isTouchLayout() {
  return window.matchMedia?.('(pointer: coarse)').matches ?? false
}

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
  const closeRef = useRef<HTMLButtonElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const suppressTap = useRef(false)
  const [retry, setRetry] = useState<{ key: string; attempt: number }>()
  // Keep the last measured window size while changing slides until the next
  // image is decoded. Nothing is retained after dismissal.
  const [imageRatio, setImageRatio] = useState<number>()
  const attempt = retry?.key === photo?.key ? retry?.attempt : undefined
  function close() {
    touch.current = null
    setRetry(undefined)
    setImageRatio(undefined)
    onClose()
  }

  useTwaBack(Boolean(photo), 80, close)

  function move(step: -1 | 1) {
    const next = photos[index + step]
    if (index >= 0 && next) {
      setRetry(undefined)
      onMove(next.key)
    }
  }

  function touchStart(event: TouchEvent) {
    const start = event.touches[0]
    suppressTap.current = event.touches.length !== 1
    touch.current =
      event.touches.length === 1 && start
        ? { id: start.identifier, x: start.clientX, y: start.clientY }
        : null
  }

  function cancelTouch() {
    touch.current = null
    suppressTap.current = true
  }

  function touchMove(event: TouchEvent) {
    const start = touch.current
    const point = event.touches[0]
    if (!start || event.touches.length !== 1 || !point || point.identifier !== start.id) {
      cancelTouch()
      return
    }
    if (Math.hypot(point.clientX - start.x, point.clientY - start.y) >= 12) {
      suppressTap.current = true
    }
  }

  function touchEnd(event: TouchEvent) {
    const start = touch.current
    touch.current = null
    if (!start || event.touches.length) return
    const end = Array.from(event.changedTouches).find((item) => item.identifier === start.id)
    if (!end) return
    const dx = end.clientX - start.x
    const dy = end.clientY - start.y
    if (Math.hypot(dx, dy) >= 12) suppressTap.current = true
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      move(dx < 0 ? 1 : -1)
    } else if (isTouchLayout() && dy >= 80 && dy > Math.abs(dx) * 1.7) {
      close()
    }
  }

  function tapEdge(event: MouseEvent<HTMLButtonElement>, step: -1 | 1) {
    const clickType = 'pointerType' in event.nativeEvent ? event.nativeEvent.pointerType : null
    // A drag starting on an edge can be followed by a synthetic click. Keyboard and
    // assistive-technology activation, which has detail 0, must still work.
    if (event.detail && suppressTap.current && (clickType === 'touch' || isTouchLayout())) return
    move(step)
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
    <Dialog.Root
      open={Boolean(photo)}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop ref={backdropRef} className="attachment-photo-backdrop" />
        <Dialog.Popup
          className="attachment-photo-viewer"
          data-panorama={imageRatio !== undefined && imageRatio >= 2.5 ? '' : undefined}
          style={
            imageRatio ? ({ '--attachment-photo-ratio': imageRatio } as CSSProperties) : undefined
          }
          initialFocus={closeRef}
          finalFocus={() => (trigger.current?.isConnected ? trigger.current : false)}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              move(event.key === 'ArrowLeft' ? -1 : 1)
            }
          }}
        >
          <Dialog.Title className="sr-only">Просмотр фото</Dialog.Title>
          {photo ? (
            <>
              <header className="attachment-photo-toolbar">
                <Dialog.Close
                  type="button"
                  className="attachment-action"
                  aria-label="Закрыть просмотр фото"
                  ref={closeRef}
                >
                  <ArrowLeft className="attachment-photo-close-touch" aria-hidden="true" />
                  <X className="attachment-photo-close-desktop" aria-hidden="true" />
                </Dialog.Close>
                <span className="attachment-photo-count" aria-live="polite">
                  {index + 1} из {photos.length}
                </span>
                {onDownload ? (
                  <button
                    type="button"
                    className="attachment-action"
                    aria-label={
                      downloadError ? 'Повторить скачивание оригинала' : 'Скачать оригинал'
                    }
                    title="Скачать оригинал"
                    disabled={downloading}
                    onClick={() => onDownload(photo.file)}
                  >
                    {downloading ? (
                      <LoaderCircle aria-hidden="true" className="attachment-spinner" />
                    ) : downloadError ? (
                      <RotateCcw aria-hidden="true" />
                    ) : (
                      <Download aria-hidden="true" />
                    )}
                  </button>
                ) : null}
              </header>

              <div
                className="attachment-photo-stage"
                onClick={clickFullscreenLetterbox}
                onTouchStart={touchStart}
                onTouchMove={touchMove}
                onTouchEnd={touchEnd}
                onTouchCancel={cancelTouch}
              >
                <div className="attachment-photo-image">
                  <ViewerImage
                    key={JSON.stringify([photo.key, attempt])}
                    photo={photo}
                    load={load}
                    reuse={attempt ? undefined : reuse}
                    onMeasure={setImageRatio}
                    onDecoded={onDecoded}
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
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
