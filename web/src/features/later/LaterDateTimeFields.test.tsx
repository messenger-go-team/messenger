import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { LaterDateTimeFields } from '@/features/later/LaterDateTimeFields'

describe('LaterDateTimeFields', () => {
  it('keeps the full editable date and the compact text purely presentational', async () => {
    const user = userEvent.setup()
    render(
      <LaterDateTimeFields
        dateId="date"
        timeId="time"
        date="2099-12-31"
        time="18:30"
        onDateChange={vi.fn()}
        onTimeChange={vi.fn()}
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Дата' })
    expect(input).toHaveValue('31.12.2099')
    expect(screen.getByText('31 . 12')).toHaveAttribute('aria-hidden', 'true')
    await user.tab()
    expect(input).toHaveFocus()
    expect(input).toHaveValue('31.12.2099')
  })

  it('keeps clear and cancel reachable, outside the calendar day grid', async () => {
    const user = userEvent.setup()
    const clear = vi.fn()
    const cancel = vi.fn()
    render(
      <LaterDateTimeFields
        dateId="date"
        timeId="time"
        date="2099-12-31"
        time="18:30"
        onDateChange={vi.fn()}
        onTimeChange={vi.fn()}
        onClearDate={clear}
        onCancel={cancel}
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Дата' })
    await user.click(input)
    const calendar = screen.getByRole('group', { name: 'Календарь' })
    expect(within(calendar).queryByRole('button', { name: 'Без срока' })).not.toBeInTheDocument()
    expect(within(calendar).queryByRole('button', { name: 'Отмена' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(cancel).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Без срока' }))
    expect(clear).toHaveBeenCalledOnce()
    expect(screen.queryByRole('group', { name: 'Календарь' })).not.toBeInTheDocument()
  })
})
