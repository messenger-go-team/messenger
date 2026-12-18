import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import type { User } from '@/api/auth'
import { login } from '@/api/auth'
import { listLater } from '@/api/later'
import { formatDateInputValue, localDateInputValue } from '@/features/later/dateInput'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { isChatAccessBlocked, resetChatAccessBlocks } from '@/features/chats/chatAccessBlock'
import { LaterPage } from '@/features/later/LaterPage'
import { LaterRemindersProvider } from '@/features/later/LaterRemindersProvider'
import { expectScrollChainWithinViewport } from '@/test/scrollChain'
import { expectMainTabs } from '@/test/mainTabs'
import { imageAttachment, reportAttachment } from '@/test/attachmentFixtures'
import { createChatListReader } from '@/features/ws/chatListReader'
import { idleSnapshot, WsContext } from '@/features/ws/ws-context'
import { server } from '../../../mocks/server'
import { seedLaterMocks } from '../../../mocks/handlers/later'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
}

const MESSAGE = {
  id: '20000000-0000-4000-8000-000000000001',
  chat_id: '10000000-0000-4000-8000-000000000001',
  seq: 1,
  sender_id: ALICE.id,
  body: 'Не забыть ответить',
  created_at: '2026-11-14T15:00:00Z',
}

async function authValue(): Promise<AuthContextValue> {
  const session = await login({ username: 'alice_1', password: 'correct-horse-battery' })
  return {
    user: ALICE,
    accessToken: session.access_token,
    isReady: true,
    isAuthenticated: true,
    logoutError: null,
    sessionLoadError: null,
    coordinatorEpoch: 0,
    retrySessionLoad: async () => undefined,
    login: async () => undefined,
    register: async () => undefined,
    logout: async () => undefined,
    updateUser: () => undefined,
  }
}

function laterView(auth: AuthContextValue) {
  return (
    <AuthContext.Provider value={auth}>
      <MemoryRouter initialEntries={['/later']}>
        <WsContext.Provider
          value={{ client: null, snapshot: idleSnapshot, chatList: createChatListReader() }}
        >
          <LaterRemindersProvider>
            <Routes>
              <Route path="/later" element={<LaterPage />} />
            </Routes>
          </LaterRemindersProvider>
        </WsContext.Provider>
      </MemoryRouter>
    </AuthContext.Provider>
  )
}

/** Просроченная запись показывает toast; тесты списка сначала скрывают его кнопкой «Позже». */
async function dismissReminderToast() {
  const toast = await screen.findByRole('region', { name: 'Напоминание' })
  await userEvent.click(within(toast).getByRole('button', { name: 'Позже' }))
}

async function expectEmptyUnscheduledGroup() {
  await waitFor(() => {
    const heading = screen.getByRole('heading', { name: /^Без срока/ })
    const group = within(heading).getByRole('button')
    expect(group).toBeDisabled()
    expect(group).toHaveAttribute('aria-description', 'Напоминаний: 0')
  })
}

function renderLater(auth: AuthContextValue) {
  return render(laterView(auth))
}

describe('LaterPage', () => {
  it('shows an attachment-only message as files in both the list and the reminder', async () => {
    const message = { ...MESSAGE, body: '', attachments: [reportAttachment, imageAttachment] }
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message,
        due_at: '2026-11-14T16:00:00Z',
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    renderLater(await authValue())

    const toast = await screen.findByRole('region', { name: 'Напоминание' })
    expect(within(toast).getByText('Файлы (2)')).toBeInTheDocument()
    await userEvent.click(within(toast).getByRole('button', { name: 'Позже' }))
    expect(await screen.findByText('Файлы (2)')).toBeInTheDocument()
  })

  it('keeps Later open beside the chat and shows a section alert if the message is unavailable', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const contextPath = '/chats/' + MESSAGE.chat_id + '/messages/' + MESSAGE.id + '/context'
    const context = {
      messages: [MESSAGE],
      target_message_id: MESSAGE.id,
      next_before_seq: MESSAGE.seq,
      next_after_seq: MESSAGE.seq,
      has_more_before: false,
      has_more_after: false,
    }
    server.use(http.get(contextPath, () => HttpResponse.json(context)))
    const user = userEvent.setup()
    renderLater(await authValue())

    await user.click(await screen.findByRole('link', { name: 'Открыть' }))
    const chat = screen.getByRole('region', { name: /^Чат/ })
    expect(await within(chat).findByText(MESSAGE.body)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Требует внимания' })).toBeInTheDocument()
    await user.click(within(chat).getByRole('link', { name: 'К списку напоминаний' }))
    expect(screen.queryByRole('region', { name: /^Чат/ })).not.toBeInTheDocument()

    server.use(
      http.get(contextPath, () => new HttpResponse(null, { status: 404 })),
      http.get(
        '/chats/' + MESSAGE.chat_id + '/messages',
        () => new HttpResponse(null, { status: 403 }),
      ),
    )
    try {
      await user.click(screen.getByRole('link', { name: 'Открыть' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Сообщение недоступно')
      expect(screen.queryByRole('link', { name: 'Открыть' })).not.toBeInTheDocument()
      await waitFor(() => expect(isChatAccessBlocked(ALICE.id, MESSAGE.chat_id)).toBe(true))
      await user.click(screen.getByRole('button', { name: 'Закрыть уведомление' }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      resetChatAccessBlocks()
    }
  })

  it('keeps keyboard focus and invalid dates inside the reschedule dialog', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const user = userEvent.setup()
    renderLater(await authValue())
    const trigger = await screen.findByRole('button', { name: 'Перенести' })
    trigger.focus()
    await user.keyboard('{Enter}')

    const dialog = screen.getByRole('dialog', { name: 'Перенести напоминание' })
    const date = within(dialog).getByLabelText('Дата')
    await waitFor(() => expect(date).toHaveFocus())
    fireEvent.change(date, { target: { value: '' } })
    await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Проверьте дату и время.')

    date.focus()
    await user.tab()
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(dialog).not.toBeInTheDocument()
  })

  it('keeps the dialog open during PATCH so Done cannot race its response', async () => {
    const entry = {
      id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
      message: MESSAGE,
      due_at: null,
      created_at: '2026-11-14T15:00:00Z',
      updated_at: '2026-11-14T15:00:00Z',
    }
    seedLaterMocks([entry])
    let markStarted!: () => void
    const requestStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.patch('/later/:id', async () => {
        markStarted()
        await pending
        return HttpResponse.json({
          entry: { ...entry, status: 'unscheduled' },
          server_time: '2026-11-14T15:00:00Z',
        })
      }),
    )
    const user = userEvent.setup()
    renderLater(await authValue())
    const trigger = await screen.findByRole('button', { name: 'Перенести' })
    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Перенести напоминание' })
    try {
      await user.click(within(dialog).getByLabelText('Дата'))
      await user.click(await screen.findByRole('button', { name: 'Без срока' }))
      await requestStarted
      await user.keyboard('{Escape}')
      expect(dialog).toBeInTheDocument()
      expect(within(dialog).getByLabelText('Дата')).toBeDisabled()
      expect(screen.queryByRole('button', { name: 'Готово' })).not.toBeInTheDocument()
    } finally {
      release()
    }
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('only toggles a category through its named counter and arrow button', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const user = userEvent.setup()
    renderLater(await authValue())
    const heading = await screen.findByRole('heading', { name: /^Без срока$/ })
    const toggle = within(heading).getByRole('button', { name: /^Без срока$/ })
    expect(toggle).toHaveAccessibleDescription('Напоминаний: 1')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await user.click(within(heading).getByText('Без срока', { exact: true }))
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    toggle.focus()
    await user.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('link', { name: 'Открыть' })).not.toBeInTheDocument()
    await user.keyboard(' ')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('link', { name: 'Открыть' })).toBeInTheDocument()
  })

  it('shows empty Important state', async () => {
    seedLaterMocks([])
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByText('Пока ничего не отложено')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Пока ничего не отложено. Откройте меню сообщения и выберите «Вернуться позже»',
      ),
    ).toBeInTheDocument()
  })

  it('shows all main tabs with Важно current', async () => {
    seedLaterMocks([])
    const auth = await authValue()
    renderLater(auth)
    await screen.findByRole('heading', { name: 'Требует внимания' })
    expectMainTabs('Важно')
  })

  it('keeps the Important list scrollable inside the viewport on mobile (min-h-0 chain)', async () => {
    seedLaterMocks([])
    const auth = await authValue()
    renderLater(auth)

    const pane = (await screen.findByRole('heading', { name: 'Требует внимания' })).closest(
      'section',
    )!
    expectScrollChainWithinViewport(pane.querySelector('.overflow-y-auto')!)
  })

  it('lifts the reminder toast above the mobile tab bar and keeps md+ position', async () => {
    server.use(
      http.get('/later', () =>
        HttpResponse.json({
          server_time: '2026-11-14T15:00:00Z',
          entries: [
            {
              id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
              message: MESSAGE,
              status: 'due',
              due_at: '2026-11-14T14:00:00Z',
              created_at: '2026-11-14T13:00:00Z',
              updated_at: '2026-11-14T13:00:00Z',
            },
          ],
        }),
      ),
    )
    const auth = await authValue()
    renderLater(auth)

    const toast = (await screen.findByRole('region', { name: 'Напоминание' })).parentElement!
    const toastClasses = toast.className.split(/\s+/)
    const navClasses = screen
      .getByRole('navigation', { name: 'Основная навигация' })
      .className.split(/\s+/)

    // Отступ toast на mobile = высота нижнего tab bar (без префикса брейкпоинта) + safe-area.
    const barHeight = navClasses.find((name) => /^h-\[\d+px\]$/.test(name))?.match(/\d+/)?.[0]
    expect(barHeight).toBeDefined()
    expect(toastClasses).toContain(
      `bottom-[calc(${Number(barHeight) + 12}px+env(safe-area-inset-bottom,0px))]`,
    )
    expect(toastClasses).not.toContain('bottom-0')
    // С md навигация в боковом rail: toast остаётся карточкой справа внизу.
    expect(toastClasses).toEqual(
      expect.arrayContaining([
        'md:bottom-6',
        'md:right-6',
        'md:left-auto',
        'md:w-[344px]',
        'lg:w-[328px]',
      ]),
    )
  })

  it('uses the shared reminders provider: one GET /later for provider and page', async () => {
    seedLaterMocks([])
    let requests = 0
    server.use(
      http.get('/later', () => {
        requests += 1
        return HttpResponse.json({ server_time: '2026-11-24T12:00:00Z', entries: [] })
      }),
    )
    renderLater(await authValue())
    expect(await screen.findByText('Пока ничего не отложено')).toBeInTheDocument()
    expect(requests).toBe(1)
  })

  it('groups entries into three sections', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: { ...MESSAGE, sender_id: '00000000-0000-4000-8000-000000000002' },
        due_at: '2020-01-01T00:00:00.000Z',
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
      {
        id: 'a2e461f6-e1d8-44ec-b633-4debfda53b9f',
        message: {
          ...MESSAGE,
          id: '20000000-0000-4000-8000-000000000002',
          body: 'Через год',
        },
        due_at: '2099-01-01T00:00:00.000Z',
        created_at: '2026-11-14T15:01:00Z',
        updated_at: '2026-11-14T15:01:00Z',
      },
      {
        id: 'b5ab7aaa-6a79-4e1a-a2db-0582d215fc4b',
        message: {
          ...MESSAGE,
          id: '20000000-0000-4000-8000-000000000003',
          body: 'Сохранить на потом',
        },
        due_at: null,
        created_at: '2026-11-14T15:02:00Z',
        updated_at: '2026-11-14T15:02:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByRole('heading', { name: /^Пора вернуться/ })).toBeInTheDocument()
    const toast = await screen.findByRole('region', { name: 'Напоминание' })
    expect(await within(toast).findByText('bob_2')).toBeInTheDocument()
    await dismissReminderToast()
    expect(screen.getByRole('heading', { name: /^Отложено/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Без срока/ })).toBeInTheDocument()
    expect(screen.getByText('Не забыть ответить')).toBeInTheDocument()
    expect(screen.getByText('Через год')).toBeInTheDocument()
    expect(screen.getByText('Сохранить на потом')).toBeInTheDocument()
    expect(await screen.findByText('bob_2')).toBeInTheDocument()
    expect(screen.getByLabelText('Важно')).toHaveAccessibleDescription('Пора вернуться: 1')
    expect(screen.getByRole('button', { name: 'Отложено' })).toHaveAccessibleDescription(
      'Напоминаний: 1',
    )
  })

  it('closes the open chat and shows all done after completing the last reminder', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    await userEvent.click(await screen.findByRole('link', { name: 'Открыть' }))
    expect(screen.getByRole('region', { name: /^Чат/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Готово' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Готово' }))
    await expectEmptyUnscheduledGroup()
    expect(await screen.findByText('Вы всё разобрали')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^Чат/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Пока ничего не отложено')).not.toBeInTheDocument()
    expect(screen.queryByText('Не забыть ответить')).not.toBeInTheDocument()
  })

  it('drops the entry and says the message is unavailable when Готово returns 404', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    server.use(
      http.post('/later/:laterId/done', () =>
        HttpResponse.json({ code: 'not_found', message: 'Сообщение недоступно.' }, { status: 404 }),
      ),
    )
    renderLater(await authValue())
    expect(await screen.findByText('Не забыть ответить')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Готово' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Готово' }))
    expect(await screen.findByText('Сообщение недоступно')).toBeInTheDocument()
    expect(screen.queryByText('Не забыть ответить')).not.toBeInTheDocument()
  })

  it('drops the entry and says the message is unavailable when reschedule returns 404', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    server.use(
      http.patch('/later/:laterId', () =>
        HttpResponse.json({ code: 'not_found', message: 'Сообщение недоступно.' }, { status: 404 }),
      ),
    )
    renderLater(await authValue())
    expect(await screen.findByText('Не забыть ответить')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Перенести' }))
    const panel = screen.getByRole('dialog', { name: 'Перенести напоминание' })
    await userEvent.click(within(panel).getByLabelText('Дата'))
    await userEvent.click(await screen.findByRole('button', { name: 'Без срока' }))
    expect(await screen.findByText('Сообщение недоступно')).toBeInTheDocument()
    expect(screen.queryByText('Не забыть ответить')).not.toBeInTheDocument()
  })

  it('rejects an overdue reschedule before PATCH and accepts today', async () => {
    const entry = {
      id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
      message: MESSAGE,
      due_at: '2020-01-02T10:30:00Z',
      created_at: '2020-01-01T10:30:00Z',
      updated_at: '2020-01-01T10:30:00Z',
    }
    seedLaterMocks([entry])
    const auth = await authValue()
    const user = userEvent.setup()
    const today = localDateInputValue()
    const oldLocal = new Date(entry.due_at)
    const oldDate = localDateInputValue(oldLocal)
    const oldTime = [
      String(oldLocal.getHours()).padStart(2, '0'),
      String(oldLocal.getMinutes()).padStart(2, '0'),
    ].join(':')
    let patchWrites = 0
    const observePatch = ({ request }: { request: Request }) => {
      if (request.method === 'PATCH' && new URL(request.url).pathname === '/later/' + entry.id) {
        patchWrites += 1
      }
    }
    server.events.on('request:start', observePatch)

    try {
      renderLater(auth)
      await dismissReminderToast()
      await user.click(await screen.findByRole('button', { name: 'Перенести' }))
      const dialog = screen.getByRole('dialog', { name: 'Перенести напоминание' })
      const date = within(dialog).getByLabelText('Дата')
      const hours = within(dialog).getByLabelText('Часы')
      const minutes = within(dialog).getByLabelText('Минуты')
      expect(date).toHaveValue(formatDateInputValue(oldDate))
      expect(hours).toHaveValue(oldTime.slice(0, 2))
      expect(minutes).toHaveValue(oldTime.slice(3))

      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'Выберите сегодняшнюю или будущую дату.',
      )
      expect(patchWrites).toBe(0)
      expect((await listLater(auth.accessToken!)).entries[0]?.due_at).toBe(entry.due_at)

      await user.click(date)
      const calendar = screen.getByRole('group', { name: 'Календарь' })
      expect(dialog).not.toContainElement(calendar)
      const todayButton = within(calendar).getByRole('button', { current: 'date' })
      await user.click(todayButton)
      expect(date).toHaveValue('Сегодня')
      await user.click(within(dialog).getByRole('button', { name: 'Выбрать' }))
      await waitFor(() => expect(dialog).not.toBeInTheDocument())
      expect(patchWrites).toBe(1)
      const saved = await listLater(auth.accessToken!)
      expect(saved.entries[0]?.due_at).toBe(new Date(today + 'T' + oldTime + ':00').toISOString())
    } finally {
      server.events.removeListener('request:start', observePatch)
    }
  })

  it('reschedules entry due_at from the list', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByRole('heading', { name: /^Без срока/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Перенести' }))
    const panel = screen.getByRole('dialog', { name: 'Перенести напоминание' })
    expect(panel.className).toContain('w-[min(calc(100%-1rem),216px)]')
    const date = within(panel).getByLabelText('Дата')
    const hours = within(panel).getByLabelText('Часы')
    const minutes = within(panel).getByLabelText('Минуты')
    date.focus()
    expect(date).toHaveFocus()
    await userEvent.clear(date)
    await userEvent.type(date, '02.01.2099')
    expect(date).toHaveValue('02.01.2099')
    await userEvent.clear(hours)
    await userEvent.type(hours, '24')
    await userEvent.click(within(panel).getByRole('button', { name: 'Выбрать' }))
    expect(within(panel).getByRole('alert')).toHaveTextContent('Проверьте дату и время.')
    await userEvent.clear(hours)
    await userEvent.type(hours, '10')
    await userEvent.clear(minutes)
    await userEvent.type(minutes, '30')
    await userEvent.click(within(panel).getByRole('button', { name: 'Выбрать' }))
    expect(await screen.findByRole('heading', { name: /^Отложено/ })).toBeInTheDocument()
    await expectEmptyUnscheduledGroup()
    const saved = await listLater(auth.accessToken!)
    expect(saved.entries[0]?.due_at).toBe(new Date('2099-01-02T10:30:00').toISOString())
  })

  it('orders equal RFC3339 instants by created_at and id, not by fraction digits', async () => {
    seedLaterMocks([
      {
        id: 'b0000000-0000-4000-8000-000000000004',
        message: { ...MESSAGE, id: '20000000-0000-4000-8000-000000000014', body: 'Больший id' },
        due_at: '2099-03-01T10:00:00.100Z',
        created_at: '2026-06-01T00:00:00.2Z',
        updated_at: '2026-06-01T00:00:00.2Z',
      },
      {
        id: 'a0000000-0000-4000-8000-000000000003',
        message: { ...MESSAGE, id: '20000000-0000-4000-8000-000000000013', body: 'Меньший id' },
        due_at: '2099-03-01T10:00:00.1Z',
        created_at: '2026-06-01T00:00:00.20Z',
        updated_at: '2026-06-01T00:00:00.20Z',
      },
      {
        id: 'c0000000-0000-4000-8000-000000000002',
        message: { ...MESSAGE, id: '20000000-0000-4000-8000-000000000012', body: 'Раньше создана' },
        due_at: '2099-03-01T10:00:00.100Z',
        created_at: '2026-06-01T00:00:00.1Z',
        updated_at: '2026-06-01T00:00:00.1Z',
      },
      {
        id: 'd0000000-0000-4000-8000-000000000001',
        message: { ...MESSAGE, id: '20000000-0000-4000-8000-000000000011', body: 'Целая секунда' },
        due_at: '2099-03-01T10:00:00Z',
        created_at: '2026-06-01T00:00:00Z',
        updated_at: '2026-06-01T00:00:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    const whole = await screen.findByText('Целая секунда')
    const earlier = screen.getByText('Раньше создана')
    const smallerId = screen.getByText('Меньший id')
    const largerId = screen.getByText('Больший id')
    expect(whole.compareDocumentPosition(earlier) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      earlier.compareDocumentPosition(smallerId) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      smallerId.compareDocumentPosition(largerId) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it.each(['scheduled', 'unscheduled'] as const)(
    'orders %s entries that differ only below a millisecond',
    async (status) => {
      const scheduled = status === 'scheduled'
      const earlier = {
        id: 'f0000000-0000-4000-8000-000000000005',
        message: { ...MESSAGE, body: 'Раньше' },
        due_at: scheduled ? '2099-03-01T10:00:00.000100Z' : null,
        created_at: scheduled ? '2026-06-01T00:00:01Z' : '2026-06-01T00:00:00.000100Z',
        updated_at: '2026-06-01T00:00:01Z',
        status,
      }
      const later = {
        ...earlier,
        id: 'a0000000-0000-4000-8000-000000000004',
        message: { ...MESSAGE, body: 'Позже' },
        due_at: scheduled ? '2099-03-01T10:00:00.000900Z' : null,
        created_at: scheduled ? '2026-06-01T00:00:00Z' : '2026-06-01T00:00:00.000900Z',
      }
      server.use(
        http.get('/later', () =>
          HttpResponse.json({
            server_time: '2026-06-01T00:00:02Z',
            entries: [earlier, later],
          }),
        ),
      )
      renderLater(await authValue())
      expect((await screen.findAllByRole('listitem')).map((item) => item.textContent)).toEqual([
        expect.stringContaining('Раньше'),
        expect.stringContaining('Позже'),
      ])
    },
  )

  it('collapses one Important group and leaves the others open', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: '2020-01-01T00:00:00.000Z',
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
      {
        id: 'a2e461f6-e1d8-44ec-b633-4debfda53b9f',
        message: {
          ...MESSAGE,
          id: '20000000-0000-4000-8000-000000000002',
          sender_id: '00000000-0000-4000-8000-000000000002',
          body: 'Через год',
        },
        due_at: '2099-01-01T00:00:00.000Z',
        created_at: '2026-11-14T15:01:00Z',
        updated_at: '2026-11-14T15:01:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    await dismissReminderToast()
    expect(await screen.findByText('Не забыть ответить')).toBeInTheDocument()
    const scheduled = screen.getByRole('button', { name: /^Отложено/ })
    expect(scheduled).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(scheduled)
    expect(scheduled).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Через год')).not.toBeInTheDocument()
    expect(screen.getByText('Не забыть ответить')).toBeInTheDocument()
    await userEvent.click(scheduled)
    expect(screen.getByText('Через год')).toBeInTheDocument()
  })

  it('reorders scheduled entries by due_at after reschedule', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: { ...MESSAGE, body: 'Десятое февраля' },
        due_at: '2099-02-10T10:00:00.000Z',
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
      {
        id: 'a2e461f6-e1d8-44ec-b633-4debfda53b9f',
        message: {
          ...MESSAGE,
          id: '20000000-0000-4000-8000-000000000002',
          body: 'Пятнадцатое февраля',
        },
        due_at: '2099-02-15T10:00:00.000Z',
        created_at: '2026-11-14T15:01:00Z',
        updated_at: '2026-11-14T15:01:00Z',
      },
    ])
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByText('Десятое февраля')).toBeInTheDocument()
    const moveButtons = screen.getAllByRole('button', { name: 'Перенести' })
    await userEvent.click(moveButtons[1]!)
    const panel = screen.getByRole('dialog', { name: 'Перенести напоминание' })
    await userEvent.clear(within(panel).getByLabelText('Дата'))
    await userEvent.type(within(panel).getByLabelText('Дата'), '2099-02-05')
    await userEvent.click(within(panel).getByRole('button', { name: 'Выбрать' }))
    await screen.findByText('Пятнадцатое февраля')
    const first = screen.getByText('Пятнадцатое февраля')
    const second = screen.getByText('Десятое февраля')
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('clears a complete error after a successful retry', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    let calls = 0
    server.use(
      http.post('/later/:laterId/done', () => {
        calls += 1
        if (calls === 1) {
          return HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 })
        }
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByText('Не забыть ответить')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Готово' }))
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Готово' }),
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось отметить готовым/i)
    await userEvent.click(screen.getByRole('button', { name: 'Готово' }))
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Готово' }),
    )
    await expectEmptyUnscheduledGroup()
    expect(screen.queryByText(/Не удалось отметить готовым/i)).not.toBeInTheDocument()
  })

  it('shows error and retry', async () => {
    server.use(
      http.get('/later', () =>
        HttpResponse.json({ code: 'unavailable', message: 'down' }, { status: 503 }),
      ),
    )
    const auth = await authValue()
    renderLater(auth)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось загрузить/i)
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
  })

  it('clears list when session ends', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const auth = await authValue()
    const { rerender } = renderLater(auth)
    expect(await screen.findByText('Не забыть ответить')).toBeInTheDocument()
    rerender(laterView({ ...auth, accessToken: null, isAuthenticated: false, user: null }))
    expect(await screen.findByText('Пока ничего не отложено')).toBeInTheDocument()
  })

  it('clears the old account immediately while the new list is loading', async () => {
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: MESSAGE,
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const auth = await authValue()
    const { rerender } = renderLater(auth)
    expect(await screen.findByText(MESSAGE.body)).toBeVisible()

    const bob = await login({ username: 'bob_2', password: 'correct-horse-battery' })
    rerender(
      laterView({
        ...auth,
        accessToken: bob.access_token,
        user: { ...ALICE, id: '00000000-0000-4000-8000-000000000002', username: 'bob_2' },
      }),
    )
    expect(screen.queryByText(MESSAGE.body)).not.toBeInTheDocument()
    expect(screen.getByRole('status', { name: /Загрузка/i })).toBeInTheDocument()
    expect(await screen.findByText('Пока ничего не отложено')).toBeVisible()
  })
})
