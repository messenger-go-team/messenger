import { Dialog } from '@base-ui/react/dialog'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  LoaderCircle,
  RotateCcw,
} from 'lucide-react'
import { useRef, useState, type RefObject, type TouchEvent } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import { useTwaBack } from '@/android/useTwaBack'
import type { RasterType } from './mediaKind'
import { type AttachmentPreviewLoader, useAttachmentPhotoSource } from './useAttachmentPhotoSource'

export interface ViewerPhoto {
  key: string
  file: MessageAttachment
  mediaType: RasterType
}

interface ViewerProps {
  photos: readonly ViewerPhoto[]
  activeKey?: string
  trigger: RefObject<HTMLButtonElement | null>
  reuse?: Blob
  load: AttachmentPreviewLoader
  onMove: (key: string) => void
  onClose: () => void
  onDownload?: (file: MessageAttachment) => void
  downloadingIds?: ReadonlySet<string>
  errors?: ReadonlyMap<string, string>
}

function ViewerImage({
  photo,
  load,
  reuse,
  onRetry,
}: {
  photo: ViewerPhoto
  load: AttachmentPreviewLoader
  reuse?: Blob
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
          onLoad={() => setDecoded(source.url)}
          onError={() => setFailed(source.url)}
        />
      ) : null}
    </>
  )
}

export function AttachmentPhotoViewer({
  photos,
  activeKey,
  trigger,
  reuse,
  load,
  onMove,
  onClose,
  onDownload,
  downloadingIds,
  errors,
}: ViewerProps) {
  const index = photos.findIndex((photo) => photo.key === activeKey)
  const photo = photos[index]
  const closeRef = useRef<HTMLButtonElement>(null)
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const [retry, setRetry] = useState<{ key: string; attempt: number }>()
  const attempt = retry?.key === photo?.key ? retry?.attempt : undefined
  function close() {
    touch.current = null
    setRetry(undefined)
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
    touch.current =
      event.touches.length === 1 && start
        ? { id: start.identifier, x: start.clientX, y: start.clientY }
        : null
  }

  function touchEnd(event: TouchEvent) {
    const start = touch.current
    touch.current = null
    if (!start || event.touches.length) return
    const end = Array.from(event.changedTouches).find((item) => item.identifier === start.id)
    if (!end) return
    const dx = end.clientX - start.x
    const dy = end.clientY - start.y
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1)
  }

  const downloading = photo && downloadingIds?.has(photo.file.id)
  const downloadError = photo && errors?.get(photo.file.id)
  return (
    <Dialog.Root
      open={Boolean(photo)}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Popup
          className="attachment-photo-viewer"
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
                  <ArrowLeft aria-hidden="true" />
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

              <div className="attachment-photo-stage">
                <div
                  className="attachment-photo-image"
                  onTouchStart={touchStart}
                  onTouchEnd={touchEnd}
                  onTouchCancel={() => (touch.current = null)}
                >
                  <ViewerImage
                    key={JSON.stringify([photo.key, attempt])}
                    photo={photo}
                    load={load}
                    reuse={attempt ? undefined : reuse}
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
                      onClick={() => move(-1)}
                    >
                      <ChevronLeft aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="attachment-action attachment-photo-next"
                      aria-label="Следующее фото"
                      aria-disabled={index >= photos.length - 1}
                      onClick={() => move(1)}
                    >
                      <ChevronRight aria-hidden="true" />
                    </button>
                  </>
                ) : null}
              </div>
              {downloadError ? (
                <p className="attachment-photo-download-error" role="status">
                  {downloadError}
                </p>
              ) : null}
            </>
          ) : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
