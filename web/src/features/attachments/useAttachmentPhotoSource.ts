import { useEffect, useState } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import type { RasterType } from './mediaKind'

export type AttachmentPreviewLoader = (id: string, signal: AbortSignal) => Promise<Blob>

interface PhotoSource {
  url: string
  blob: Blob
}

export function useAttachmentPhotoSource(
  file: MessageAttachment,
  mediaType: RasterType,
  load: AttachmentPreviewLoader,
  reuse?: Blob,
) {
  const { id, size_bytes: expectedSize } = file
  const [source, setSource] = useState<PhotoSource | null>()
  useEffect(() => {
    const controller = new AbortController()
    let objectURL: string | undefined
    // The viewer may reuse a decoded original from its open session with its own object URL,
    // independent of the previous image or tile's lifetime.
    const result = reuse ? Promise.resolve(reuse) : load(id, controller.signal)
    void result
      .then((blob) => {
        if (controller.signal.aborted) return
        if (!blob || blob.size !== expectedSize || blob.size === 0) {
          setSource(null)
          return
        }
        // Downloads use octet-stream. Only use History's verified raster MIME in <img>.
        const raster = blob.slice(0, blob.size, mediaType)
        objectURL = URL.createObjectURL(raster)
        setSource({ url: objectURL, blob: raster })
      })
      .catch(() => {
        if (!controller.signal.aborted) setSource(null)
      })
    return () => {
      controller.abort()
      if (objectURL) URL.revokeObjectURL(objectURL)
    }
  }, [expectedSize, id, load, mediaType, reuse])
  return source
}
