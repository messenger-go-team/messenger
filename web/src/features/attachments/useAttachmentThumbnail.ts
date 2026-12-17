import { useEffect, useState } from 'react'
import type { MessageAttachment } from '@/api/attachments'
import type { AttachmentPreviewLoader } from './useAttachmentPhotoSource'

// Limit concurrent feed requests independently of the on-demand viewer.
const waiting = new Set<() => void>()
let inFlight = 0

async function thumbnailSlot(signal: AbortSignal, load: () => Promise<Blob>): Promise<Blob | null> {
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

type ViewportVisit = { near: true }

interface ThumbnailSource {
  visit: ViewportVisit
  url: string
}

export function useAttachmentThumbnail(
  { id, size_bytes: originalSize }: MessageAttachment,
  load: AttachmentPreviewLoader,
  visit: ViewportVisit | null,
) {
  const [source, setSource] = useState<ThumbnailSource>()
  useEffect(() => {
    if (!visit) return
    const controller = new AbortController()
    let objectURL: string | undefined
    void thumbnailSlot(controller.signal, () => load(id, controller.signal))
      .then((blob) => {
        if (controller.signal.aborted || !blob || blob.size >= originalSize) return
        objectURL = URL.createObjectURL(blob)
        setSource({ visit, url: objectURL })
      })
      .catch(() => {
        // Keep the manual action; a missing/failed derivative never loads the original.
      })
    return () => {
      controller.abort()
      if (objectURL) URL.revokeObjectURL(objectURL)
    }
  }, [id, load, originalSize, visit])
  return source && source.visit === visit ? source.url : undefined
}
