import { useEffect, useState } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import type { RasterType } from './mediaKind'

export type AttachmentPreviewLoader = (id: string, signal: AbortSignal) => Promise<Blob>

// Share the preview queue between inline thumbnails and the viewer.
const waiting = new Set<() => void>()
let inFlight = 0

async function previewSlot(signal: AbortSignal, load: () => Promise<Blob>): Promise<Blob | null> {
  if (signal.aborted) return null
  const acquired = await new Promise<boolean>((resolve) => {
    const ready = () => {
      waiting.delete(ready)
      signal.removeEventListener('abort', ready)
      const canStart = !signal.aborted
      if (canStart) inFlight += 1
      resolve(canStart)
    }
    if (inFlight < 3) ready()
    else {
      waiting.add(ready)
      signal.addEventListener('abort', ready, { once: true })
    }
  })
  if (!acquired) return null
  try {
    return signal.aborted ? null : await load()
  } finally {
    inFlight -= 1
    waiting.values().next().value?.()
  }
}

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
    // A selected, decoded inline image can be reused without tying the dialog to
    // a URL that scrolling may revoke. No cached data is kept after closing.
    const result = reuse
      ? Promise.resolve(reuse)
      : previewSlot(controller.signal, () => load(id, controller.signal))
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
