import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { AttachmentPicker, type AttachmentPickerKind } from './AttachmentPicker'
import type { AttachmentDraftFile } from './useAttachmentDraft'

function options() {
  return {
    kind: null,
    files: [],
    loadingLimits: false,
    limitsError: null,
    validationError: null,
    totalBytes: 0,
    accept: '.pdf,.txt',
    canSend: false,
    caption: '',
    maxCaptionLength: 4000,
    onOpen: vi.fn(),
    onPick: vi.fn(),
    onRemove: vi.fn(),
    onRetry: vi.fn(),
    onRetryLimits: vi.fn(),
    onCaptionChange: vi.fn(),
    onSend: vi.fn(),
    onClose: vi.fn(),
  } satisfies ComponentProps<typeof AttachmentPicker>
}

const file = new File(['some data'], 'смета.pdf', { type: 'application/pdf' })
const failed: AttachmentDraftFile = {
  key: 'example',
  status: 'error',
  file,
  previewUrl: null,
  error: 'Ошибка загрузки',
}

describe('AttachmentPicker', () => {
  it('opens the file picker through the paperclip menu and returns focus on Escape', async () => {
    const user = userEvent.setup()
    const props = options()
    function Harness() {
      const [kind, setKind] = useState<AttachmentPickerKind | null>(null)
      return (
        <AttachmentPicker {...props} kind={kind} onOpen={setKind} onClose={() => setKind(null)} />
      )
    }
    render(<Harness />)
    const paperclip = screen.getByRole('button', { name: 'Прикрепить' })
    await user.click(paperclip)
    await user.click(await screen.findByRole('button', { name: 'Файл' }))
    const dialog = await screen.findByRole('dialog', { name: 'Отправить файл' })
    expect(within(dialog).getByRole('button', { name: 'Добавить файлы' })).toBeEnabled()
    const selected = screen.getByTestId('attachment-input')
    await user.upload(selected, file)
    expect(props.onPick).toHaveBeenCalledWith([file])
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(paperclip).toHaveFocus()
  })

  it('shows total size and errors, and routes removal and retry to the selected file', async () => {
    const user = userEvent.setup()
    const props = options()
    render(
      <AttachmentPicker
        {...props}
        kind="file"
        files={[failed]}
        validationError="Общий размер превышен"
        totalBytes={file.size}
      />,
    )
    expect(screen.getByText('смета.pdf')).toBeVisible()
    expect(screen.getByText('Общий размер: 9 Б')).toBeVisible()
    expect(screen.getByText('Ошибка загрузки')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('Общий размер превышен')
    expect(screen.getByRole('button', { name: 'Отправить вложения' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Повторить загрузку: смета.pdf' }))
    await user.click(screen.getByRole('button', { name: 'Убрать файл: смета.pdf' }))
    expect(props.onRetry).toHaveBeenCalledWith('example')
    expect(props.onRemove).toHaveBeenCalledWith('example')
  })

  it('identifies an invalid file inline and disables adding files at the limit', () => {
    render(
      <AttachmentPicker
        {...options()}
        kind="file"
        files={[
          { ...failed, status: 'selected', error: null },
          {
            ...failed,
            key: 'other',
            file: new File(['x'], 'extra.zip'),
            status: 'selected',
            error: 'Формат файла не поддерживается.',
          },
        ]}
        fileLimit={2}
      />,
    )
    const invalidFile = screen.getByText('extra.zip').closest('li')!
    expect(within(invalidFile).getByText('Формат файла не поддерживается.')).toBeVisible()
    expect(within(invalidFile).queryByRole('button', { name: /Повторить загрузку/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Добавить файлы' })).toBeDisabled()
  })

  it('waits for server limits and never submits the parent composer from the caption', async () => {
    const props = options()
    const parentSubmit = vi.fn()
    const { rerender } = render(
      <form onSubmit={parentSubmit}>
        <AttachmentPicker {...props} kind="file" loadingLimits />
      </form>,
    )
    expect(screen.getByRole('button', { name: 'Добавить файлы' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Загружаем лимиты')
    rerender(
      <form onSubmit={parentSubmit}>
        <AttachmentPicker
          {...props}
          kind="file"
          files={[{ ...failed, status: 'selected', error: null }]}
          canSend
        />
      </form>,
    )
    const caption = screen.getByRole('textbox', { name: 'Добавить подпись' })
    fireEvent.change(caption, { target: { value: 'Смета для ремонта' } })
    expect(fireEvent.keyDown(caption, { key: 'Enter' })).toBe(false)
    expect(props.onCaptionChange).toHaveBeenCalledWith('Смета для ремонта')
    expect(props.onSend).toHaveBeenCalledTimes(1)
    expect(parentSubmit).not.toHaveBeenCalled()
  })

  it('can cancel a pending upload without enabling any send controls', async () => {
    const user = userEvent.setup()
    const props = options()
    render(
      <AttachmentPicker
        {...props}
        kind="file"
        sending
        canSend
        files={[{ ...failed, status: 'uploading', error: null }]}
      />,
    )
    expect(screen.getByText('Загрузка…')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Отправить вложения' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps a 4096 code-point caption with an emoji and clips 4097 code points (#417)', () => {
    const props = { ...options(), maxCaptionLength: 4096 }
    const caption4096 = `🙂${'Ж'.repeat(4094)}Ω`
    const caption4097 = `🙂${'Ж'.repeat(4095)}Ω`
    render(
      <AttachmentPicker
        {...props}
        kind="file"
        files={[{ ...failed, status: 'selected', error: null }]}
        canSend
      />,
    )
    const caption = screen.getByRole('textbox', { name: 'Добавить подпись' }) as HTMLInputElement

    fireEvent.change(caption, { target: { value: caption4096 } })
    expect(caption.maxLength).toBe(-1)
    expect(props.onCaptionChange).toHaveBeenLastCalledWith(caption4096)

    fireEvent.change(caption, { target: { value: caption4097 } })
    expect(props.onCaptionChange).toHaveBeenLastCalledWith(`🙂${'Ж'.repeat(4095)}`)
  })
})
