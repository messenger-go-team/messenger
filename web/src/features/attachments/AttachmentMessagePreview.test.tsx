import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageAttachment } from '@/api/attachments'
import { MessageAttachments } from './MessageAttachments'
import { MAX_AUTO_PREVIEW_BYTES, MAX_PREVIEW_BYTES } from './mediaKind'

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

  it.each([700 * 1024, 10 * 1024 * 1024])(
    'opens a %i-byte photo in the viewer only on demand and releases it on close',
    async (size) => {
      const bytes = new Blob([new Uint8Array(size)])
      const load = vi.fn(async () => bytes)
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:large-photo')
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
      const download = vi.fn()
      const { container } = render(
        <MessageAttachments
          attachments={[{ ...photo, size_bytes: size }]}
          preview={{ key: 'chat', load }}
          onDownload={download}
        />,
      )
      intersect(0)
      expect(load).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Показать фото: IMG_6045.jpeg' }))
      const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
      const image = await waitFor(() => {
        const node = viewer.querySelector('img')
        expect(node).toHaveAttribute('src', 'blob:large-photo')
        return node!
      })
      fireEvent.load(image)
      expect(image).toBeVisible()
      expect(load).toHaveBeenCalledExactlyOnceWith(photo.id, expect.any(AbortSignal))
      expect(download).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Закрыть просмотр фото' }))
      await waitFor(() => expect(viewer).not.toBeInTheDocument())
      expect(revoke).toHaveBeenCalledWith('blob:large-photo')

      intersect(0, false)
      intersect(0)
      expect(screen.getByRole('button', { name: 'Показать фото: IMG_6045.jpeg' })).toBeEnabled()
      expect(load).toHaveBeenCalledTimes(1)
      expect(container.querySelector('img')).toBeNull()
      expect(screen.getByRole('button', { name: 'Скачать: IMG_6045.jpeg' })).toBeEnabled()
    },
  )

  it('fetches none of three 10 MiB originals on intersection or return', () => {
    const load = vi.fn()
    render(
      <MessageAttachments
        attachments={Array.from({ length: 3 }, (_, i) => ({
          ...photo,
          id: String(i),
          size_bytes: 10 * 1024 * 1024,
        }))}
        preview={{ key: 'chat', load }}
      />,
    )
    for (const index of [0, 1, 2]) {
      intersect(index)
      intersect(index, false)
      intersect(index)
    }
    expect(screen.getAllByRole('button', { name: 'Показать фото: IMG_6045.jpeg' })).toHaveLength(3)
    expect(load).not.toHaveBeenCalled()
  })

  it('offers retry for a failed manual preview without retrying by itself', async () => {
    const size = MAX_AUTO_PREVIEW_BYTES + 1
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(new Blob([new Uint8Array(size)]))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: size }]}
        preview={{ key: 'chat', load }}
      />,
    )
    intersect(0)
    fireEvent.click(screen.getByRole('button', { name: 'Показать фото: IMG_6045.jpeg' }))
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    expect(await screen.findByRole('status', { name: '' })).toHaveTextContent(
      'Не удалось открыть фото',
    )
    expect(load).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Повторить просмотр' }))
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:retry'))
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('reuses an inline photo, restores focus on Escape, and downloads only on request', async () => {
    const load = vi.fn(async () => photoBytes)
    vi.spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:inline')
      .mockReturnValue('blob:viewer')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const onDownload = vi.fn()
    const { container } = render(
      <MessageAttachments
        attachments={[photo]}
        preview={{ key: 'chat', load }}
        onDownload={onDownload}
      />,
    )
    intersect(0)
    await waitFor(() =>
      expect(container.querySelector('img')).toHaveAttribute('src', 'blob:inline'),
    )
    fireEvent.load(container.querySelector('img')!)
    const trigger = screen.getByRole('button', { name: 'Открыть фото: IMG_6045.jpeg' })
    trigger.focus()
    fireEvent.click(trigger)
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:viewer'))
    expect(load).toHaveBeenCalledOnce()
    expect(onDownload).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Скачать оригинал' }))
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(photo)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Закрыть просмотр фото' }), {
      key: 'Escape',
    })
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:viewer')
  })

  it('navigates only between photos of this message and never prefetches other large originals', async () => {
    const size = MAX_AUTO_PREVIEW_BYTES + 1
    const photos = [
      { ...photo, id: 'one', file_name: 'one.jpeg', size_bytes: size },
      { ...photo, id: 'two', file_name: 'two.png', media_type: 'image/png', size_bytes: size },
      {
        ...photo,
        id: 'three',
        file_name: 'three.webp',
        media_type: 'image/webp',
        size_bytes: size,
      },
    ]
    const pdf = { ...photo, id: 'pdf', file_name: 'notes.pdf', media_type: 'application/pdf' }
    const load = vi.fn<(id: string, signal: AbortSignal) => Promise<Blob>>(
      async () => new Blob([new Uint8Array(size)]),
    )
    const create = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:two')
      .mockReturnValueOnce('blob:three')
      .mockReturnValueOnce('blob:back')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const { rerender } = render(
      <MessageAttachments
        attachments={[photos[0], pdf, ...photos.slice(1)]}
        preview={{ key: 'chat', load }}
      />,
    )
    for (let index = 0; index < photos.length; index += 1) intersect(index)
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Показать фото: two.png' }))
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(viewer).toHaveTextContent('2 из 3')
    expect(load).toHaveBeenCalledExactlyOnceWith('two', expect.any(AbortSignal))
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:three'))
    expect(viewer).toHaveTextContent('3 из 3')
    expect(screen.getByRole('button', { name: 'Следующее фото' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(revoke).toHaveBeenCalledWith('blob:two')
    const area = viewer.querySelector('.attachment-photo-image')!
    fireEvent.touchStart(area, { touches: [{ identifier: 4, clientX: 45, clientY: 100 }] })
    fireEvent.touchEnd(area, {
      touches: [],
      changedTouches: [{ identifier: 4, clientX: 145, clientY: 106 }],
    })
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:back'))
    expect(viewer).toHaveTextContent('2 из 3')
    expect(load.mock.calls.map(([id]) => id)).toEqual(['two', 'three', 'two'])
    rerender(<MessageAttachments attachments={photos} preview={{ key: 'new-chat', load }} />)
    expect(viewer).not.toBeInTheDocument()
    expect(revoke).toHaveBeenCalledWith('blob:back')
  })

  it('keeps photos over 10 MiB downloadable without offering a preview', () => {
    const load = vi.fn()
    render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: MAX_PREVIEW_BYTES + 1 }]}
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
