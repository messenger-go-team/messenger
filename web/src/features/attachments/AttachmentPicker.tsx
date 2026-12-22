import { useTwaBack } from '@/android/useTwaBack'
import { useId, useRef, useState } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import { Popover } from '@base-ui/react/popover'
import {
  AlertCircle,
  ArrowUp,
  Check,
  File,
  Image,
  LoaderCircle,
  Paperclip,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { formatAttachmentSize } from '@/api/attachments'
import { limitTextEdit } from '@/lib/codePoints'
import { useCodePointLimit } from '@/lib/useCodePointLimit'
import type { AttachmentDraftFile } from './useAttachmentDraft'
import './attachments.css'

export type AttachmentPickerKind = 'media' | 'file'

interface AttachmentPickerProps {
  disabled?: boolean
  kind: AttachmentPickerKind | null
  files: readonly AttachmentDraftFile[]
  loadingLimits: boolean
  limitsError: string | null
  validationError: string | null
  totalBytes: number
  accept: string
  mediaLabel?: 'Фото' | 'Видео' | 'Фото или видео'
  limitDescription?: string
  fileLimit?: number
  canSend: boolean
  sending?: boolean
  caption: string
  maxCaptionLength: number
  onOpen: (kind: AttachmentPickerKind) => void
  onPick: (files: File[]) => void
  onRemove: (key: string) => void
  onRetry: (key: string) => void
  onRetryLimits: () => void
  onCaptionChange: (value: string) => void
  onSend: () => void
  onClose: () => void
}

function bindDialogViewport(dialogViewport: HTMLDivElement | null) {
  const viewport = window.visualViewport
  if (!dialogViewport || !viewport) return
  // The portal is outside #root, so the app's keyboard resize does not move it.
  const positionInVisibleArea = () => {
    dialogViewport.style.top = `${viewport.offsetTop}px`
    dialogViewport.style.left = `${viewport.offsetLeft}px`
    dialogViewport.style.height = `${viewport.height}px`
    dialogViewport.style.width = `${viewport.width}px`
  }
  positionInVisibleArea()
  viewport.addEventListener('resize', positionInVisibleArea)
  viewport.addEventListener('scroll', positionInVisibleArea)
  return () => {
    viewport.removeEventListener('resize', positionInVisibleArea)
    viewport.removeEventListener('scroll', positionInVisibleArea)
  }
}

function DraftFile({
  entry,
  media,
  busy,
  onRemove,
  onRetry,
}: {
  entry: AttachmentDraftFile
  media: boolean
  busy: boolean
  onRemove: () => void
  onRetry: () => void
}) {
  const { file, status, error, previewUrl } = entry
  const label = status === 'uploading' ? 'Загрузка…' : status === 'ready' ? 'Загружен' : null
  // Only render local raster/video previews; unsupported formats keep a neutral placeholder.
  const raster = /^image\/(?:avif|gif|jpeg|png|webp)$/i.test(file.type)
  const video = /^video\/(?:mp4|quicktime|webm)$/i.test(file.type)
  const localPreview = previewUrl?.startsWith('blob:') ? previewUrl : null
  return (
    <li
      className="attachment-draft-item"
      data-status={status}
      data-failed={Boolean(error) || status === 'error' ? true : undefined}
    >
      {media ? (
        <div className="attachment-preview">
          {localPreview && raster ? (
            <img src={localPreview} alt="" draggable={false} />
          ) : localPreview && video ? (
            <video src={localPreview} playsInline muted preload="metadata" />
          ) : (
            <Image aria-hidden="true" />
          )}
        </div>
      ) : null}
      <div className="attachment-draft-detail">
        {!media ? (
          <span className="attachment-file-glyph">
            <File aria-hidden="true" />
          </span>
        ) : null}
        <div className="attachment-file-description">
          <p className="attachment-file-name" title={file.name}>
            {file.name}
          </p>
          <p className="attachment-file-meta">
            {formatAttachmentSize(file.size)}
            {label ? (
              <span role="status" className="attachment-file-status">
                {status === 'uploading' ? (
                  <LoaderCircle aria-hidden="true" className="attachment-spinner" />
                ) : (
                  <Check aria-hidden="true" />
                )}
                {label}
              </span>
            ) : null}
          </p>
          {error || status === 'error' ? (
            <p className="attachment-item-error" role="status">
              {error || 'Не удалось загрузить файл'}
            </p>
          ) : null}
        </div>
        {status === 'error' ? (
          <button
            type="button"
            className="attachment-action"
            aria-label={`Повторить загрузку: ${file.name}`}
            title="Повторить загрузку"
            onClick={onRetry}
            disabled={busy}
          >
            <RotateCcw aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="attachment-action"
          aria-label={`Убрать файл: ${file.name}`}
          title="Убрать файл"
          onClick={onRemove}
          disabled={busy}
        >
          <Trash2 aria-hidden="true" />
        </button>
      </div>
    </li>
  )
}

/** The chat owns the draft and send lifecycle; the picker owns only presentation and focus. */
export function AttachmentPicker({
  disabled,
  kind,
  files,
  loadingLimits,
  limitsError,
  validationError,
  totalBytes,
  accept,
  mediaLabel = 'Фото или видео',
  limitDescription,
  fileLimit,
  canSend,
  sending,
  caption,
  maxCaptionLength,
  onOpen,
  onPick,
  onRemove,
  onRetry,
  onRetryLimits,
  onCaptionChange,
  onSend,
  onClose,
}: AttachmentPickerProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const captionRef = useCodePointLimit(maxCaptionLength)
  const clipRef = useRef<HTMLButtonElement>(null)
  const chooseRef = useRef<HTMLInputElement>(null)
  const describedBy = useId()
  const modalOpen = kind !== null
  useTwaBack(menuOpen && !modalOpen && !disabled, 55, () => setMenuOpen(false))
  const media = kind === 'media'
  const chooseDisabled = Boolean(
    disabled ||
    loadingLimits ||
    limitsError ||
    !accept ||
    sending ||
    (fileLimit !== undefined && files.length >= fileLimit),
  )
  const sendDisabled = Boolean(disabled || !canSend || sending || !files.length)

  function chooseKind(nextKind: AttachmentPickerKind) {
    setMenuOpen(false)
    onOpen(nextKind)
  }

  return (
    <>
      <Popover.Root open={menuOpen && !modalOpen && !disabled} onOpenChange={setMenuOpen}>
        <Popover.Trigger
          type="button"
          ref={clipRef}
          className="attachment-clip"
          disabled={disabled}
          aria-label="Прикрепить"
          title="Прикрепить"
        >
          <Paperclip aria-hidden="true" />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner
            side="top"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="attachment-popover-position"
          >
            <Popover.Popup
              className="attachment-popover"
              aria-label="Тип вложения"
              finalFocus={() => (modalOpen ? false : clipRef.current)}
            >
              <button type="button" onClick={() => chooseKind('media')}>
                <Image aria-hidden="true" /> {mediaLabel}
              </button>
              <button type="button" onClick={() => chooseKind('file')}>
                <File aria-hidden="true" /> Файл
              </button>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>

      <Dialog.Root
        open={modalOpen}
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="attachment-backdrop" />
          <Dialog.Viewport ref={bindDialogViewport} className="attachment-viewport">
            <Dialog.Popup
              className="attachment-dialog"
              aria-describedby={limitDescription ? describedBy : undefined}
              finalFocus={clipRef}
            >
              <header className="attachment-dialog-heading">
                <Dialog.Title>{media ? 'Отправить медиа' : 'Отправить файл'}</Dialog.Title>
                <Dialog.Close type="button" className="attachment-action" aria-label="Закрыть">
                  <X aria-hidden="true" />
                </Dialog.Close>
              </header>
              <div className="attachment-dialog-body">
                {files.length ? (
                  <ul
                    className={
                      media ? 'attachment-draft attachment-draft-media' : 'attachment-draft'
                    }
                    data-count={files.length}
                    aria-label="Выбранные вложения"
                  >
                    {files.map((entry) => (
                      <DraftFile
                        key={entry.key}
                        entry={entry}
                        busy={Boolean(sending)}
                        media={media}
                        onRemove={() => onRemove(entry.key)}
                        onRetry={() => onRetry(entry.key)}
                      />
                    ))}
                  </ul>
                ) : null}
                <div className="attachment-picker-controls">
                  <input
                    type="file"
                    multiple
                    hidden
                    ref={chooseRef}
                    data-testid="attachment-input"
                    accept={accept}
                    aria-label="Выбрать вложения"
                    disabled={chooseDisabled}
                    onChange={(event) => {
                      const chosen = Array.from(event.currentTarget.files ?? [])
                      event.currentTarget.value = ''
                      if (chosen.length && !chooseDisabled) onPick(chosen)
                    }}
                  />
                  <button
                    type="button"
                    className="attachment-text-button"
                    disabled={chooseDisabled}
                    onClick={() => chooseRef.current?.click()}
                  >
                    <Plus aria-hidden="true" />
                    {media ? `Добавить ${mediaLabel.toLocaleLowerCase('ru-RU')}` : 'Добавить файлы'}
                  </button>
                  {loadingLimits ? <p role="status">Загружаем лимиты…</p> : null}
                  {limitsError ? (
                    <>
                      <p className="attachment-item-error" role="alert">
                        {limitsError}
                      </p>
                      <button
                        type="button"
                        className="attachment-text-button"
                        onClick={onRetryLimits}
                        disabled={sending}
                      >
                        <RotateCcw aria-hidden="true" /> Повторить загрузку лимитов
                      </button>
                    </>
                  ) : null}
                  {!loadingLimits && !limitsError && !accept ? (
                    <p role="status">
                      {media ? 'Выбор медиа сейчас недоступен' : 'Загрузка файлов недоступна'}
                    </p>
                  ) : null}
                  {limitDescription ? <p id={describedBy}>{limitDescription}</p> : null}
                </div>
              </div>
              <footer className="attachment-dialog-footer">
                {files.length ? (
                  <p className="attachment-total">
                    Общий размер: {formatAttachmentSize(totalBytes)}
                  </p>
                ) : null}
                {validationError ? (
                  <p role="alert" className="attachment-validation">
                    <AlertCircle aria-hidden="true" />
                    {validationError}
                  </p>
                ) : null}
                <div className="attachment-caption-row">
                  <input
                    type="text"
                    ref={captionRef}
                    className="attachment-caption"
                    aria-label="Добавить подпись"
                    placeholder="Добавить подпись"
                    value={caption}
                    disabled={sending}
                    onChange={(event) =>
                      onCaptionChange(
                        limitTextEdit(caption, event.currentTarget.value, maxCaptionLength),
                      )
                    }
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                      event.preventDefault()
                      if (!sendDisabled) onSend()
                    }}
                  />
                  <button
                    type="button"
                    className="attachment-send"
                    aria-label="Отправить вложения"
                    disabled={sendDisabled}
                    onClick={onSend}
                  >
                    {sending ? (
                      <LoaderCircle aria-hidden="true" className="attachment-spinner" />
                    ) : (
                      <ArrowUp aria-hidden="true" />
                    )}
                  </button>
                </div>
              </footer>
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
