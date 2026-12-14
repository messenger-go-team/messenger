import { Download, File, Image, LoaderCircle, RotateCcw, Video } from 'lucide-react'
import { formatAttachmentSize, type MessageAttachment } from '@/api/attachments'
import './attachments.css'

interface MessageAttachmentsProps {
  attachments?: readonly MessageAttachment[]
  onDownload?: (file: MessageAttachment) => void
  downloadingIds?: ReadonlySet<string>
  errors?: ReadonlyMap<string, string>
}

/** History and WebSocket describe the same cards. Only the download callback fetches bytes. */
export function MessageAttachments({
  attachments,
  onDownload,
  downloadingIds,
  errors,
}: MessageAttachmentsProps) {
  if (!attachments?.length) return null

  const allMedia = attachments.every(({ media_type }) => /^(?:image|video)\//i.test(media_type))
  return (
    <ul
      className={allMedia ? 'attachment-message attachment-message-media' : 'attachment-message'}
      aria-label="Вложения к сообщению"
      data-count={attachments.length}
    >
      {attachments.map((file) => {
        const { id, file_name, media_type, size_bytes } = file
        const busy = downloadingIds?.has(id)
        const error = errors?.get(id)
        const TypeIcon = /^image\//i.test(media_type)
          ? Image
          : /^video\//i.test(media_type)
            ? Video
            : File
        const DownloadIcon = busy ? LoaderCircle : error ? RotateCcw : Download
        return (
          <li key={id} className="attachment-message-item">
            <div className="attachment-message-content">
              <span className="attachment-file-glyph" aria-hidden="true">
                <TypeIcon />
              </span>
              <div className="attachment-file-description">
                <p className="attachment-file-name" title={file_name}>
                  {file_name}
                </p>
                <p className="attachment-file-meta">
                  {formatAttachmentSize(size_bytes)}
                  {busy ? ' · Скачивание…' : null}
                </p>
              </div>
              {onDownload ? (
                <button
                  type="button"
                  className="attachment-action attachment-download"
                  aria-label={`${error ? 'Повторить скачивание' : 'Скачать'}: ${file_name}`}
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
}
