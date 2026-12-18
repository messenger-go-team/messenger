import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { MessageAttachment } from '@/api/attachments'
import { MessageAttachments } from './MessageAttachments'

const pdf: MessageAttachment = {
  id: 'pdf',
  file_name: 'смета.pdf',
  size_bytes: 4096,
  media_type: 'application/pdf',
}
const image: MessageAttachment = {
  id: 'image',
  file_name: 'план.png',
  size_bytes: 2150,
  media_type: 'image/png',
}

describe('MessageAttachments', () => {
  it('preserves server order and downloads through the authenticated callback only', async () => {
    const onDownload = vi.fn()
    const { container } = render(
      <MessageAttachments attachments={[image, pdf]} onDownload={onDownload} />,
    )
    const list = screen.getByRole('list', { name: 'Вложения к сообщению' })
    const items = within(list).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('план.png')
    expect(items[1]).toHaveTextContent('смета.pdf')
    expect(items[1]).toHaveTextContent('4 КБ')
    const download = within(items[0]).getByRole('button', { name: 'Скачать: план.png' })
    expect(download).toHaveTextContent('Скачать')
    expect(container.querySelector('a[href], img[src], video[src]')).toBeNull()
    await userEvent.click(download)
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(image)
  })

  it('shows an error and retry only for the failed file, and disables an in-progress download', async () => {
    const onDownload = vi.fn()
    render(
      <MessageAttachments
        attachments={[image, pdf]}
        onDownload={onDownload}
        downloadingIds={new Set([pdf.id])}
        errors={new Map([[image.id, 'Скачивание не удалось']])}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Скачивание не удалось')
    expect(screen.getByRole('button', { name: 'Скачать: смета.pdf' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Повторить скачивание: план.png' }))
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(image)
  })

  it('shows the photo and download controls without a file-details panel', async () => {
    const onDownload = vi.fn()
    render(
      <MessageAttachments
        attachments={[image]}
        preview={{ key: 'chat', load: vi.fn(), loadThumbnail: vi.fn() }}
        onDownload={onDownload}
      />,
    )
    const list = screen.getByRole('list', { name: 'Вложения к сообщению' })
    expect(within(list).queryByText(image.file_name)).toBeNull()
    expect(within(list).queryByText('2,1 КБ')).toBeNull()
    expect(within(list).getByRole('button', { name: 'Показать фото: план.png' })).toBeVisible()

    await userEvent.click(within(list).getByRole('button', { name: 'Скачать: план.png' }))
    expect(onDownload).toHaveBeenCalledExactlyOnceWith(image)
  })

  it('marks individual media tiles without moving the layout or marking unrelated downloads', () => {
    const other = { ...image, id: 'other', file_name: 'второе.png' }
    const { rerender } = render(
      <MessageAttachments
        attachments={[image, other]}
        mine
        errors={new Map([[other.id, 'Не удалось скачать']])}
      />,
    )
    expect(screen.getByRole('list')).toHaveAttribute('data-mine', 'true')
    const [first, second] = screen.getAllByRole('listitem')
    expect(first).not.toHaveAttribute('data-failed')
    expect(second).toHaveAttribute('data-failed', 'true')

    rerender(<MessageAttachments attachments={[image, other]} mine sendFailed />)
    // Send failures are message-wide; do not single out an arbitrary attachment.
    for (const tile of screen.getAllByRole('listitem')) {
      expect(tile).toHaveAttribute('data-failed', 'true')
    }
  })
})
