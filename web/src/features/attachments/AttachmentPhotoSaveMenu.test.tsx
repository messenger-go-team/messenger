import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhotoViewerDialog } from '@/features/photo-viewer/PhotoViewerDialog'
import { AttachmentPhotoSaveMenu } from './AttachmentPhotoSaveMenu'

const original = new Blob(['decoded original'], { type: 'image/png' })

function mockedNavigator(platform: {
  userAgent: string
  platform?: string
  maxTouchPoints?: number
}) {
  const share = vi.fn<(data: ShareData) => Promise<void>>().mockResolvedValue(undefined)
  const canShare = vi.fn<(data: ShareData) => boolean>().mockReturnValue(true)
  vi.stubGlobal(
    'navigator',
    Object.create(window.navigator, {
      userAgent: { value: platform.userAgent },
      platform: { value: platform.platform ?? '' },
      maxTouchPoints: { value: platform.maxTouchPoints ?? 0 },
      share: { value: share },
      canShare: { value: canShare },
    }),
  )
  return { share, canShare }
}

afterEach(() => vi.unstubAllGlobals())

describe('AttachmentPhotoSaveMenu', () => {
  it.each([
    { userAgent: 'iPhone' },
    { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 },
  ])('shares the decoded original as a File on Apple touch devices (%j)', async (platform) => {
    const { share, canShare } = mockedNavigator(platform)
    const onDownload = vi.fn()
    const user = userEvent.setup()
    render(
      <AttachmentPhotoSaveMenu fileName="снимок.png" original={original} onDownload={onDownload} />,
    )
    await user.click(screen.getByRole('button', { name: 'Сохранить фото' }))
    const save = await screen.findByRole('menuitem', { name: 'Сохранить в Фото' })
    expect(share).not.toHaveBeenCalled()
    await user.click(save)
    expect(share).toHaveBeenCalledTimes(1)
    const file = share.mock.calls[0][0].files?.[0]
    expect(file).toBeInstanceOf(File)
    expect(file?.name).toBe('снимок.png')
    expect(file?.type).toBe('image/png')
    expect(file?.size).toBe(original.size)
    expect(canShare).toHaveBeenCalledWith({ files: [file] })
    expect(onDownload).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'undefined result', 'sync failure'] as const)(
    'handles Safari share outcome: %s',
    async (outcome) => {
      const { share } = mockedNavigator({ userAgent: 'iPhone' })
      if (outcome === 'cancelled') {
        share.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
      } else if (outcome === 'undefined result') {
        share.mockImplementationOnce(() => undefined as unknown as Promise<void>)
      } else {
        share.mockImplementationOnce(() => {
          throw new DOMException('Not allowed', 'NotAllowedError')
        })
      }
      const user = userEvent.setup()
      render(
        <AttachmentPhotoSaveMenu fileName="снимок.png" original={original} onDownload={vi.fn()} />,
      )
      await user.click(screen.getByRole('button', { name: 'Сохранить фото' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Сохранить в Фото' }))
      expect(share).toHaveBeenCalledTimes(1)
      if (outcome === 'sync failure') {
        expect(screen.getByRole('status')).toHaveTextContent('Не удалось открыть меню iOS')
      } else {
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
      }
    },
  )

  it('does not share while loading and leaves download available', async () => {
    const { share } = mockedNavigator({ userAgent: 'iPhone' })
    const onDownload = vi.fn()
    const user = userEvent.setup()
    render(<AttachmentPhotoSaveMenu fileName="снимок.png" onDownload={onDownload} />)
    await user.click(screen.getByRole('button', { name: 'Сохранить фото' }))
    expect(await screen.findByRole('menuitem', { name: 'Сохранить в Фото' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await user.click(screen.getByRole('menuitem', { name: 'Скачать файл' }))
    expect(onDownload).toHaveBeenCalledTimes(1)
    expect(share).not.toHaveBeenCalled()
  })

  it.each([
    { userAgent: 'Android' },
    { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 0 },
    { userAgent: 'iPhone', unsupported: true },
  ])(
    'uses the existing one-tap download instead of a menu when unsupported (%j)',
    async (platform) => {
      const { canShare, share } = mockedNavigator(platform)
      if (platform.unsupported) canShare.mockReturnValue(false)
      const onDownload = vi.fn()
      render(
        <AttachmentPhotoSaveMenu
          fileName="снимок.png"
          original={original}
          onDownload={onDownload}
        />,
      )
      await userEvent.click(screen.getByRole('button', { name: 'Скачать оригинал' }))
      expect(onDownload).toHaveBeenCalledTimes(1)
      expect(share).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    },
  )

  it('closes the menu with Escape without closing the photo dialog', async () => {
    mockedNavigator({ userAgent: 'iPhone' })
    const user = userEvent.setup()
    const close = vi.fn()
    render(
      <PhotoViewerDialog
        open
        title="Просмотр фото"
        trigger={{ current: null }}
        onClose={close}
        toolbar={
          <AttachmentPhotoSaveMenu fileName="снимок.png" original={original} onDownload={vi.fn()} />
        }
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Сохранить фото' }))
    expect(await screen.findByRole('menu')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
