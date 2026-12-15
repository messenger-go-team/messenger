import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageAttachment } from '@/api/attachments'
import { MessageAttachments } from './MessageAttachments'
import { MAX_AUTO_PREVIEW_BYTES } from './mediaKind'

const photo: MessageAttachment = {
  id: 'photo',
  file_name: 'IMG_6045.jpeg',
  media_type: 'image/jpeg',
  size_bytes: 3,
}

const photoBytes = new Blob(['jpg'], { type: 'application/octet-stream' })

let observers: IntersectionObserverCallback[]
const disconnect = vi.fn()

function intersect(index: number, isIntersecting = true) {
  act(() =>
    observers[index]([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver),
  )
}

beforeEach(() => {
  observers = []
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        observers.push(callback)
      }
      observe() {}
      disconnect = disconnect
    },
  )
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('sent photos', () => {
  it('starts on intersection, renders the raster and releases the URL when it leaves view', async () => {
    const load = vi.fn(async () => photoBytes)
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const onDownload = vi.fn()
    const { container } = render(
      <MessageAttachments
        attachments={[photo]}
        preview={{ key: 'chat', load }}
        onDownload={onDownload}
      />,
    )

    expect(load).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    intersect(0)
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'blob:photo'))
    expect(create.mock.calls[0][0]).toMatchObject({ type: 'image/jpeg', size: photoBytes.size })
    fireEvent.load(container.querySelector('img')!)
    expect(container.querySelector('img')).toHaveAttribute('data-ready', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Скачать: IMG_6045.jpeg' }))
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(photo)

    intersect(0, false)
    expect(revoke).toHaveBeenCalledWith('blob:photo')
    expect(container.querySelector('img')).toBeNull()
  })

  it('drops a late preview when chat/session changes and keeps download available', async () => {
    let finish!: (blob: Blob) => void
    const load = vi.fn<(id: string, signal: AbortSignal) => Promise<Blob>>(
      () => new Promise((resolve) => (finish = resolve)),
    )
    const create = vi.spyOn(URL, 'createObjectURL')
    const onDownload = vi.fn()
    const ui = (key: string) => (
      <MessageAttachments attachments={[photo]} preview={{ key, load }} onDownload={onDownload} />
    )
    const { container, rerender } = render(ui('a:chat'))
    intersect(0)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    rerender(ui('b:chat'))
    expect(load.mock.calls[0][1].aborted).toBe(true)
    await act(async () => finish(photoBytes))
    expect(create).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('button', { name: 'Скачать: IMG_6045.jpeg' })).toBeEnabled()
  })

  it('does not request non-raster files or SVG', () => {
    const load = vi.fn()
    render(
      <MessageAttachments
        attachments={[
          { ...photo, media_type: 'image/svg+xml' },
          { ...photo, id: 'pdf', media_type: 'application/pdf' },
        ]}
        preview={{ key: 'chat', load }}
      />,
    )
    expect(observers).toHaveLength(0)
    expect(load).not.toHaveBeenCalled()
  })

  it.each([700 * 1024, 10 * 1024 * 1024])('loads a %i-byte photo lazily', async (size) => {
    const bytes = new Blob([new Uint8Array(size)])
    const load = vi.fn(async () => bytes)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:large-photo')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { container } = render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: size }]}
        preview={{ key: 'chat', load }}
      />,
    )

    expect(load).not.toHaveBeenCalled()
    intersect(0)
    await waitFor(() =>
      expect(container.querySelector('img')).toHaveAttribute('src', 'blob:large-photo'),
    )
    expect(load).toHaveBeenCalledExactlyOnceWith(photo.id, expect.any(AbortSignal))
  })

  it('keeps large photos downloadable without starting an automatic preview', () => {
    const load = vi.fn()
    render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: MAX_AUTO_PREVIEW_BYTES + 1 }]}
        preview={{ key: 'chat', load }}
        onDownload={vi.fn()}
      />,
    )
    expect(observers).toHaveLength(0)
    expect(load).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Скачать: IMG_6045.jpeg' })).toBeEnabled()
  })

  it('keeps the normal card when the image cannot decode', async () => {
    const load = vi.fn(async () => photoBytes)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { container } = render(
      <MessageAttachments
        attachments={[photo]}
        preview={{ key: 'chat', load }}
        onDownload={vi.fn()}
      />,
    )
    intersect(0)
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'blob:photo'))
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('button', { name: 'Скачать: IMG_6045.jpeg' })).toBeEnabled()
  })
})
