import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { login } from '@/api/auth'
import { listLater } from '@/api/later'
import { localDateInputValue } from '@/features/later/dateInput'
import { MessageLaterMenu } from '@/features/later/MessageLaterMenu'
import { server } from '../../../mocks/server'
import { INITIAL_CHAT_ID } from '../../../mocks/data/history'

describe('MessageLaterMenu', () => {
  it('saves without due_at as null and lists the entry', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000002"
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
    expect(await screen.findByRole('status')).toHaveTextContent(/Сохранено без срока/i)
    const list = await listLater(session.access_token)
    expect(list.entries).toHaveLength(1)
    expect(list.entries[0]?.due_at).toBeNull()
    expect(list.entries[0]?.status).toBe('unscheduled')
  })

  it('clears the success notice timer on unmount', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const { unmount } = render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000002"
      />,
    )
    const schedule = vi.spyOn(window, 'setTimeout')
    const cancel = vi.spyOn(window, 'clearTimeout')
    try {
      await userEvent.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
      await userEvent.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
      expect(await screen.findByRole('status')).toBeInTheDocument()
      const timerIndex = schedule.mock.calls.findIndex(([, delay]) => delay === 2500)
      expect(timerIndex).toBeGreaterThanOrEqual(0)
      const noticeTimer = schedule.mock.results[timerIndex]?.value

      unmount()

      expect(cancel).toHaveBeenCalledWith(noticeTimer)
    } finally {
      schedule.mockRestore()
      cancel.mockRestore()
    }
  })

  it('opens custom time picker from Выбрать время', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000003"
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
    expect(screen.getByText('Напомнить')).toBeInTheDocument()
    expect(screen.getByLabelText('Дата')).toBeInTheDocument()
    expect(screen.getByLabelText('Часы')).toBeInTheDocument()
    expect(screen.getByLabelText('Минуты')).toBeInTheDocument()
  })

  it('keeps the reminder year readable at 360px and saves the selected due_at', async () => {
    const viewport = Object.assign(new EventTarget(), {
      width: 360,
      height: 800,
      offsetLeft: 0,
      offsetTop: 0,
    })
    vi.stubGlobal('visualViewport', viewport)
    try {
      const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
      const user = userEvent.setup()
      render(
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000003"
        />,
      )
      await user.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))

      const dialog = screen.getByRole('dialog', { name: 'Напомнить' })
      expect(dialog).toHaveStyle({ width: '282px', left: '39px' })
      const date = within(dialog).getByLabelText('Дата')
      const hours = within(dialog).getByLabelText('Часы')
      const minutes = within(dialog).getByLabelText('Минуты')
      await waitFor(() => expect(date).toHaveFocus())
      await user.clear(date)
      await user.type(date, '31.12.2099')
      expect(date).toHaveValue('31.12.2099')
      await user.clear(hours)
      await user.type(hours, '10')
      await user.clear(minutes)
      await user.type(minutes, '30')
      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))

      expect(await screen.findByRole('status')).toBeInTheDocument()
      const saved = await listLater(session.access_token)
      expect(saved.entries[0]?.due_at).toBe(new Date('2099-12-31T10:30:00').toISOString())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('prefills the local date and time on each open and saves them without edits', async () => {
    vi.setSystemTime(new Date(2026, 11, 4, 23, 59, 38))
    try {
      const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
      const user = userEvent.setup()
      render(
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000003"
        />,
      )
      const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
      await user.click(trigger)
      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))

      const firstDialog = screen.getByRole('dialog', { name: 'Напомнить' })
      expect(within(firstDialog).getByLabelText('Дата')).toHaveValue('Сегодня')
      expect(within(firstDialog).getByLabelText('Часы')).toHaveValue('23')
      expect(within(firstDialog).getByLabelText('Минуты')).toHaveValue('59')
      await user.keyboard('{Escape}')
      await waitFor(() => expect(trigger).toHaveFocus())

      vi.setSystemTime(new Date(2026, 11, 5, 0, 0, 29))
      await user.click(trigger)
      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))

      const dialog = screen.getByRole('dialog', { name: 'Напомнить' })
      expect(within(dialog).getByLabelText('Дата')).toHaveValue('Сегодня')
      expect(within(dialog).getByLabelText('Часы')).toHaveValue('00')
      expect(within(dialog).getByLabelText('Минуты')).toHaveValue('00')
      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))

      expect(await screen.findByRole('status')).toHaveTextContent('Напоминание сохранено')
      const saved = await listLater(session.access_token)
      expect(saved.entries[0]?.due_at).toBe(new Date(2026, 11, 5, 0, 0).toISOString())
      expect(saved.entries[0]?.status).toBe('due')
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a past reminder date before POST and accepts today', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const today = localDateInputValue()
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayValue = localDateInputValue(yesterday)
    const user = userEvent.setup()
    let postWrites = 0
    const observePost = ({ request }: { request: Request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname === '/later') postWrites += 1
    }
    server.events.on('request:start', observePost)

    try {
      render(
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000003"
        />,
      )
      await user.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
      const dialog = screen.getByRole('dialog', { name: 'Напомнить' })
      const date = within(dialog).getByLabelText('Дата')
      const hours = within(dialog).getByLabelText('Часы')
      const minutes = within(dialog).getByLabelText('Минуты')
      expect(date).toHaveValue('Сегодня')

      fireEvent.change(date, { target: { value: yesterdayValue } })
      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'Выберите сегодняшнюю или будущую дату.',
      )
      expect(postWrites).toBe(0)

      fireEvent.change(date, { target: { value: today } })
      fireEvent.change(hours, { target: { value: '10' } })
      fireEvent.change(minutes, { target: { value: '34' } })
      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))
      expect(await screen.findByRole('status')).toBeInTheDocument()
      expect(postWrites).toBe(1)
      const saved = await listLater(session.access_token)
      expect(saved.entries[0]?.due_at).toBe(new Date(today + 'T10:34:00').toISOString())
    } finally {
      server.events.removeListener('request:start', observePost)
    }
  })

  it('keeps the trigger visible for touch and portals the menu', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const { container } = render(
      <div style={{ overflow: 'hidden', height: 40 }}>
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000004"
        />
      </div>,
    )
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    expect(trigger.parentElement?.className).toContain('opacity-100')
    await userEvent.click(trigger)
    const menu = await screen.findByRole('menu', { name: 'Вернуться позже' })
    expect(menu).toBeInTheDocument()
    expect(container.contains(menu)).toBe(false)
    expect(document.body.contains(menu)).toBe(true)
    expect(menu.parentElement).toHaveAttribute('data-placement')
  })

  it('keeps both panels inside the visual viewport and repositions on resize and pan', async () => {
    const viewport = Object.assign(new EventTarget(), {
      width: 667,
      height: 300,
      offsetLeft: 20,
      offsetTop: 30,
    })
    vi.stubGlobal('visualViewport', viewport)
    try {
      const user = userEvent.setup()
      render(
        <MessageLaterMenu
          accessToken="test-token"
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000004"
        />,
      )
      const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
      const anchor = vi
        .spyOn(trigger, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(620, 140, 28, 28))
      await user.click(trigger)
      const menu = screen.getByRole('menu', { name: 'Вернуться позже' }).parentElement!
      Object.defineProperty(menu, 'scrollHeight', { value: 192 })
      viewport.dispatchEvent(new Event('resize'))
      expect(menu).toHaveStyle({ top: '130px', left: '435px', width: '244px', maxHeight: '284px' })

      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
      const picker = screen.getByRole('dialog', { name: 'Напомнить' })
      Object.defineProperty(picker, 'scrollHeight', { value: 177 })
      viewport.dispatchEvent(new Event('resize'))
      expect(picker).toHaveStyle({
        top: '145px',
        left: '397px',
        width: '282px',
        maxHeight: '284px',
      })

      Object.assign(viewport, { width: 375, height: 667, offsetLeft: 0, offsetTop: 0 })
      anchor.mockReturnValue(new DOMRect(300, 160, 28, 28))
      viewport.dispatchEvent(new Event('resize'))
      expect(picker).toHaveStyle({
        top: '245px',
        left: '46.5px',
        width: '282px',
        maxHeight: '651px',
      })

      Object.assign(viewport, { height: 160, offsetTop: 40 })
      viewport.dispatchEvent(new Event('scroll'))
      expect(picker).toHaveStyle({ top: '48px', maxHeight: '144px' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('docks the phone time picker to the selected bubble and clamps it in a short viewport', async () => {
    const viewport = Object.assign(new EventTarget(), {
      width: 375,
      height: 812,
      offsetLeft: 0,
      offsetTop: 0,
    })
    vi.stubGlobal('visualViewport', viewport)
    try {
      const user = userEvent.setup()
      const { getByTestId } = render(
        <div data-message-id="message">
          <div data-message-action-surface data-testid="bubble">
            Сообщение
          </div>
          <MessageLaterMenu
            accessToken="test"
            chatId={INITIAL_CHAT_ID}
            messageId="message"
            align="end"
            compactPill
          />
        </div>,
      )
      // Match the chat bubble selector without depending on the test-only data attribute.
      const bubble = getByTestId('bubble')
      vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 502, 176, 60))
      await user.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
      await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
      const picker = screen.getByRole('dialog', { name: 'Напомнить' })
      Object.defineProperty(picker, 'scrollHeight', { value: 216 })
      act(() => {
        viewport.dispatchEvent(new Event('resize'))
      })
      expect(picker).toHaveStyle({ left: '16px', top: '502px', width: '282px' })
      Object.assign(viewport, { height: 240, offsetTop: 24 })
      act(() => {
        viewport.dispatchEvent(new Event('resize'))
      })
      expect(picker).toHaveStyle({ top: '40px', maxHeight: '224px' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('dims only after a preset is highlighted and does not click through the dimmer', async () => {
    const user = userEvent.setup()
    const onOutside = vi.fn()
    render(
      <>
        <button type="button" onClick={onOutside}>
          Вне меню
        </button>
        <MessageLaterMenu accessToken="test" chatId={INITIAL_CHAT_ID} messageId="message" />
      </>,
    )
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    const dimmer = () => document.querySelector<HTMLElement>('[data-slot="later-menu-dimmer"]')
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(dimmer()).toBeNull()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Через 1 час' })).toHaveFocus()
    expect(dimmer()).not.toBeNull()
    await user.click(dimmer()!)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(onOutside).not.toHaveBeenCalled()
  })

  it('marks only the held touch preset until pointer release, cancel or exit', async () => {
    const user = userEvent.setup()
    render(<MessageLaterMenu accessToken="test" chatId={INITIAL_CHAT_ID} messageId="message" />)
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    await user.click(trigger)
    const save = screen.getByRole('menuitem', { name: 'Просто сохранить' })
    const hour = screen.getByRole('menuitem', { name: 'Через 1 час' })
    const touch = { pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0 }

    fireEvent.pointerDown(hour, touch)
    expect(hour).toHaveAttribute('data-pressed', 'true')
    expect(save).not.toHaveAttribute('data-pressed')
    fireEvent.pointerUp(hour, { ...touch, pointerId: 8 })
    expect(hour).toHaveAttribute('data-pressed', 'true')
    fireEvent.pointerUp(hour, touch)
    expect(hour).not.toHaveAttribute('data-pressed')

    fireEvent.pointerDown(save, touch)
    fireEvent.pointerCancel(save, touch)
    expect(save).not.toHaveAttribute('data-pressed')
    fireEvent.pointerDown(hour, touch)
    fireEvent.pointerLeave(hour, touch)
    expect(hour).not.toHaveAttribute('data-pressed')

    fireEvent.pointerDown(hour, touch)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitem', { name: 'Через 1 час' })).not.toHaveAttribute(
      'data-pressed',
    )
  })

  it('Escape closes the nested calendar first, then restores the message trigger', async () => {
    const user = userEvent.setup()
    render(<MessageLaterMenu accessToken="test" chatId={INITIAL_CHAT_ID} messageId="message" />)
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
    const dialog = screen.getByRole('dialog', { name: 'Напомнить' })
    const date = within(dialog).getByLabelText('Дата')
    await user.click(date)
    expect(screen.getByRole('group', { name: 'Календарь' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Календарь' })).not.toBeInTheDocument()
    expect(dialog).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Напомнить' })).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('moves focus into the menu and closes the previous panel', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const user = userEvent.setup()
    render(
      <>
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000005"
        />
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000006"
        />
      </>,
    )
    const [first, second] = screen.getAllByRole('button', { name: 'Действия с сообщением' })
    first?.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitem', { name: 'Просто сохранить' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Через 1 час' })).toHaveFocus()
    await user.click(second!)
    expect(screen.getAllByRole('menu', { name: 'Вернуться позже' })).toHaveLength(1)
    await user.keyboard('{Escape}')
    expect(second).toHaveFocus()
    expect(screen.queryByRole('menu', { name: 'Вернуться позже' })).not.toBeInTheDocument()

    first?.focus()
    await user.keyboard('{Enter}')
    await user.tab()
    expect(second).toHaveFocus()
    expect(screen.queryByRole('menu', { name: 'Вернуться позже' })).not.toBeInTheDocument()
  })

  it('dismisses the menu on an outside click without taking focus from its target', async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Другое действие</button>
        <MessageLaterMenu
          accessToken="test-token"
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000005"
        />
      </>,
    )
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    const outside = screen.getByRole('button', { name: 'Другое действие' })

    await user.click(trigger)
    await user.click(screen.getByText('Вернуться позже'))
    expect(screen.getByRole('menu', { name: 'Вернуться позже' })).toBeVisible()

    await user.click(outside)
    expect(screen.queryByRole('menu', { name: 'Вернуться позже' })).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(outside).toHaveFocus()
  })

  it('focuses the date field and returns to the same trigger on Escape', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const user = userEvent.setup()
    render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000007"
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    trigger.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('menuitem', { name: 'Выбрать время' }))
    const dialog = screen.getByRole('dialog', { name: 'Напомнить' })
    await waitFor(() => expect(within(dialog).getByLabelText('Дата')).toHaveFocus())
    within(dialog).getByLabelText('Дата').focus()
    await user.tab()
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('menu', { name: 'Вернуться позже' })).not.toBeInTheDocument()
    expect(screen.queryByText('Напомнить')).not.toBeInTheDocument()
  })

  it('returns focus to the trigger after saving', async () => {
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const user = userEvent.setup()
    render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000002"
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    trigger.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
    expect(await screen.findByRole('status')).toHaveTextContent(/Сохранено без срока/i)
    expect(trigger).toBeEnabled()
    expect(trigger).toHaveFocus()
  })

  it('shows a save error inside the open menu', async () => {
    server.use(
      http.post('/later', () =>
        HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 }),
      ),
    )
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    render(
      <MessageLaterMenu
        accessToken={session.access_token}
        chatId={INITIAL_CHAT_ID}
        messageId="20000000-0000-4000-8000-000000000002"
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
    const menu = screen.getByRole('menu', { name: 'Вернуться позже' })
    await userEvent.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Не удалось сохранить/i)
    expect(menu.contains(alert)).toBe(true)
  })

  it.each(['menu', 'picker'])(
    'keeps keyboard focus and allows retry after a 503 in the %s',
    async (panel) => {
      let attempts = 0
      server.use(
        http.post('/later', () => {
          attempts += 1
          if (attempts === 1) {
            return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
          }
        }),
      )
      const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
      const user = userEvent.setup()
      render(
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000002"
        />,
      )
      const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
      trigger.focus()
      await user.keyboard('{Enter}')

      let submit = screen.getByRole('menuitem', { name: 'Просто сохранить' })
      if (panel === 'picker') {
        await user.keyboard('{ArrowUp}{Enter}')
        await waitFor(() => expect(screen.getByLabelText('Дата')).toHaveFocus())
        await user.tab()
        expect(screen.getByLabelText('Часы')).toHaveFocus()
        await user.tab()
        expect(screen.getByLabelText('Минуты')).toHaveFocus()
        await user.tab()
        submit = screen.getByRole('button', { name: 'Выбрать' })
      }
      expect(submit).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось сохранить/i)
      expect(submit).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(await screen.findByRole('status')).toBeVisible()
      expect(attempts).toBe(2)
      expect(trigger).toHaveFocus()
    },
  )

  it('keeps focus in the new panel when the previous save completes', async () => {
    let release!: () => void
    const saveDelay = new Promise<void>((resolve) => {
      release = resolve
    })
    let attempts = 0
    server.use(
      http.post('/later', async () => {
        attempts += 1
        await saveDelay
      }),
    )
    const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
    const user = userEvent.setup()
    render(
      <>
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000002"
        />
        <MessageLaterMenu
          accessToken={session.access_token}
          chatId={INITIAL_CHAT_ID}
          messageId="20000000-0000-4000-8000-000000000003"
        />
      </>,
    )
    const [first, second] = screen.getAllByRole('button', { name: 'Действия с сообщением' })
    await user.click(first!)
    await user.keyboard('{Enter}{Enter}')
    expect(screen.getByRole('menuitem', { name: 'Просто сохранить' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    try {
      await user.click(second!)
      const secondItem = screen.getByRole('menuitem', { name: 'Просто сохранить' })
      expect(secondItem).toHaveFocus()
      release()
      expect(await screen.findByRole('status')).toHaveTextContent('Сохранено без срока')
      expect(attempts).toBe(1)
      expect(secondItem).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(second).toHaveFocus()
    } finally {
      release()
    }
  })
})
