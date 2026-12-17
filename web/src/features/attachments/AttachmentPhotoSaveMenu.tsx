import { Menu } from '@base-ui/react/menu'
import { Download, Image, LoaderCircle, RotateCcw } from 'lucide-react'
import { useState } from 'react'

interface SaveMenuProps {
  fileName: string
  original?: Blob
  downloading?: boolean
  downloadError?: string
  onDownload: () => void
}

function supportsAppleTouchShare() {
  const { userAgent, platform, maxTouchPoints, canShare, share } = navigator
  const appleTouch =
    /iPhone|iPad|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
  return appleTouch && typeof canShare === 'function' && typeof share === 'function'
}

export function AttachmentPhotoSaveMenu({
  fileName,
  original,
  downloading,
  downloadError,
  onDownload,
}: SaveMenuProps) {
  const [shareError, setShareError] = useState(false)
  const appleTouchShare = supportsAppleTouchShare()
  // The original already belongs to this viewer session. Do not fetch it again:
  // waiting before navigator.share can lose Safari's transient activation.
  const shareFile =
    appleTouchShare && original
      ? new File([original], fileName, { type: original.type })
      : undefined
  const data = shareFile ? { files: [shareFile] } : undefined
  const canShareFile = data !== undefined && navigator.canShare(data)
  const DownloadIcon = downloading ? LoaderCircle : downloadError ? RotateCcw : Download

  function share() {
    if (!data || !canShareFile) return
    setShareError(false)
    function handleShareError(error: unknown) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setShareError(true)
    }
    try {
      // Invoke directly from the tap. Promise.resolve also accepts implementations
      // that return no promise; an async wrapper before share could lose activation.
      void Promise.resolve(navigator.share(data)).catch(handleShareError)
    } catch (error) {
      handleShareError(error)
    }
  }

  if (!appleTouchShare || (original && !canShareFile)) {
    return (
      <button
        type="button"
        className="attachment-action"
        aria-label={downloadError ? 'Повторить скачивание оригинала' : 'Скачать оригинал'}
        title="Скачать оригинал"
        disabled={downloading}
        onClick={onDownload}
      >
        <DownloadIcon
          aria-hidden="true"
          className={downloading ? 'attachment-spinner' : undefined}
        />
      </button>
    )
  }

  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger
          className="attachment-action attachment-photo-save-trigger"
          aria-label="Сохранить фото"
          title="Сохранить фото"
          disabled={downloading}
          onClick={() => setShareError(false)}
        >
          <DownloadIcon
            aria-hidden="true"
            className={downloading ? 'attachment-spinner' : undefined}
          />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner
            side="bottom"
            align="end"
            sideOffset={10}
            collisionPadding={8}
            className="attachment-photo-save-positioner"
          >
            <Menu.Popup className="attachment-photo-save-menu" aria-label="Меню сохранения фото">
              <Menu.Item
                className="attachment-photo-save-item"
                disabled={!canShareFile}
                onClick={share}
              >
                <Image aria-hidden="true" />
                Сохранить в Фото
              </Menu.Item>
              <Menu.Item className="attachment-photo-save-item" onClick={onDownload}>
                <Download aria-hidden="true" />
                {downloadError ? 'Повторить скачивание' : 'Скачать файл'}
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {shareError ? (
        <p role="status" className="attachment-photo-share-error">
          Не удалось открыть меню iOS. Попробуйте ещё раз.
        </p>
      ) : null}
    </>
  )
}
