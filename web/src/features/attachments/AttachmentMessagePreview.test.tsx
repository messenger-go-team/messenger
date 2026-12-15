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

  it('reuses decoded photos only within the open scoped gallery, without prefetch', async () => {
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
      .mockReturnValueOnce('blob:reopened')
      .mockReturnValueOnce('blob:new-scope')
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
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:two'))
    fireEvent.load(viewer.querySelector('img')!)
    expect(create).toHaveBeenCalledTimes(1)
    expect(viewer).toHaveTextContent('2 из 3')
    expect(load).toHaveBeenCalledExactlyOnceWith('two', expect.any(AbortSignal))
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    await waitFor(() => expect(viewer.querySelector('img')).toHaveAttribute('src', 'blob:three'))
    fireEvent.load(viewer.querySelector('img')!)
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
    expect(load.mock.calls.map(([id]) => id)).toEqual(['two', 'three'])
    expect(revoke).toHaveBeenCalledWith('blob:three')
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть просмотр фото' }))
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
    expect(revoke).toHaveBeenCalledWith('blob:back')

    fireEvent.click(screen.getByRole('button', { name: 'Показать фото: two.png' }))
    const reopened = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    await waitFor(() =>
      expect(reopened.querySelector('img')).toHaveAttribute('src', 'blob:reopened'),
    )
    fireEvent.load(reopened.querySelector('img')!)
    expect(load.mock.calls.map(([id]) => id)).toEqual(['two', 'three', 'two'])

    // A user/chat/epoch change remounts this gallery even with matching file IDs.
    const countBefore = observers.length
    rerender(<MessageAttachments attachments={photos} preview={{ key: 'new-scope', load }} />)
    expect(reopened).not.toBeInTheDocument()
    expect(revoke).toHaveBeenCalledWith('blob:reopened')
    for (let index = countBefore; index < observers.length; index += 1) intersect(index)
    fireEvent.click(screen.getByRole('button', { name: 'Показать фото: two.png' }))
    const otherScope = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    await waitFor(() =>
      expect(otherScope.querySelector('img')).toHaveAttribute('src', 'blob:new-scope'),
    )
    expect(load.mock.calls.map(([id]) => id)).toEqual(['two', 'three', 'two', 'two'])

    rerender(<MessageAttachments attachments={photos} />)
    expect(otherScope).not.toBeInTheDocument()
    expect(revoke).toHaveBeenCalledWith('blob:new-scope')
  })

  it('uses touch edge buttons and closes only on a deliberate downward swipe', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:touch')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const size = MAX_AUTO_PREVIEW_BYTES + 1
    const load = vi.fn(async () => new Blob([new Uint8Array(size)]))
    const { container } = render(
      <MessageAttachments
        attachments={['one.jpeg', 'two.jpeg', 'three.jpeg'].map((name) => ({
          ...photo,
          id: name,
          file_name: name,
          size_bytes: size,
        }))}
        preview={{ key: 'chat', load }}
      />,
    )
    for (let index = 0; index < 3; index += 1) intersect(index)
    const trigger = screen.getByRole('button', { name: 'Показать фото: one.jpeg' })
    trigger.focus()
    fireEvent.click(trigger)
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    const stage = viewer.querySelector('.attachment-photo-stage')!
    const area = viewer.querySelector('.attachment-photo-image')!
    const next = screen.getByRole('button', { name: 'Следующее фото' })
    const previous = screen.getByRole('button', { name: 'Предыдущее фото' })
    const point = (x: number, y: number, identifier = 3) => ({
      identifier,
      clientX: x,
      clientY: y,
    })
    const swipe = (target: Element, dx: number, dy: number) => {
      fireEvent.touchStart(target, { touches: [point(180, 200)] })
      fireEvent.touchMove(target, { touches: [point(180 + dx, 200 + dy)] })
      fireEvent.touchEnd(target, { touches: [], changedTouches: [point(180 + dx, 200 + dy)] })
    }
    const tap = (target: Element) => {
      fireEvent.touchStart(target, { touches: [point(180, 200)] })
      fireEvent.touchEnd(target, { touches: [], changedTouches: [point(180, 200)] })
      fireEvent.click(target, { detail: 1 })
    }
    tap(area)
    expect(viewer).toHaveTextContent('1 из 3')
    tap(next)
    expect(viewer).toHaveTextContent('2 из 3')
    tap(previous)
    expect(viewer).toHaveTextContent('1 из 3')
    swipe(next, -108, 6)
    fireEvent.click(next, { detail: 1 })
    expect(viewer).toHaveTextContent('2 из 3')
    for (const [dx, dy] of [
      [3, -120],
      [0, 40],
      [95, 105],
    ])
      swipe(area, dx, dy)
    fireEvent.touchStart(stage, { touches: [point(180, 200), point(220, 210, 4)] })
    fireEvent.touchEnd(stage, { touches: [], changedTouches: [point(181, 350)] })
    expect(viewer).toHaveTextContent('2 из 3')
    expect(container.querySelector('.attachment-preview-trigger')).not.toBeNull()
    swipe(area, 5, 120)
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('closes on the narrow desktop fullscreen letterbox, not on the photo or download', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wide')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const size = MAX_AUTO_PREVIEW_BYTES + 1
    const load = vi.fn(async () => new Blob([new Uint8Array(size)]))
    const onDownload = vi.fn()
    render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: size }]}
        preview={{ key: 'chat', load }}
        onDownload={onDownload}
      />,
    )
    intersect(0)
    fireEvent.click(screen.getByRole('button', { name: 'Показать фото: IMG_6045.jpeg' }))
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    // JSDOM cannot evaluate the layout's media query.
    document.querySelector<HTMLElement>('.attachment-photo-backdrop')!.style.display = 'none'
    const img = await waitFor(() => {
      const node = viewer.querySelector('img')!
      expect(node).toHaveAttribute('src', 'blob:wide')
      return node
    })
    Object.defineProperties(img, { naturalWidth: { value: 1600 }, naturalHeight: { value: 800 } })
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 60, y: 80, width: 800, height: 600 }),
    )
    fireEvent.load(img)
    expect(screen.queryByRole('button', { name: 'Следующее фото' })).toBeNull()
    fireEvent.click(img, { clientX: 450, clientY: 400 })
    expect(viewer).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Скачать оригинал' }))
    expect(onDownload).toHaveBeenCalledOnce()
    expect(viewer).toBeVisible()
    fireEvent.click(img, { clientX: 450, clientY: 120 })
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
  })

  it('keeps desktop lightbox contents open and restores focus after an outside click', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:desktop')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const size = MAX_AUTO_PREVIEW_BYTES + 1
    render(
      <MessageAttachments
        attachments={[{ ...photo, size_bytes: size }]}
        caption="Подпись открытого сообщения"
        preview={{ key: 'chat', load: async () => new Blob([new Uint8Array(size)]) }}
      />,
    )
    intersect(0)
    const trigger = screen.getByRole('button', { name: 'Показать фото: IMG_6045.jpeg' })
    trigger.focus()
    fireEvent.click(trigger)
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    const backdrop = document.querySelector<HTMLElement>('.attachment-photo-backdrop')!
    backdrop.style.display = 'block'
    expect(backdrop).toBeInTheDocument()
    expect(viewer).not.toContainElement(backdrop)
    const portrait = await waitFor(() => {
      const node = viewer.querySelector('img')!
      expect(node).toHaveAttribute('src', 'blob:desktop')
      return node
    })
    Object.defineProperties(portrait, {
      naturalWidth: { value: 500 },
      naturalHeight: { value: 1000 },
    })
    fireEvent.load(portrait)
    expect(viewer.style.getPropertyValue('--attachment-photo-ratio')).toBe('0.5')
    expect(viewer).not.toHaveAttribute('data-panorama')
    const caption = screen.getByRole('region', { name: 'Подпись к фото' })
    fireEvent.click(caption)
    fireEvent.click(viewer.querySelector('.attachment-photo-image')!)
    expect(viewer).toBeVisible()
    fireEvent.click(backdrop, { button: 2 })
    expect(viewer).toBeVisible()
    fireEvent.click(backdrop)
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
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
