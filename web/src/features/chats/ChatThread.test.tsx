import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '@/api/auth'
import { login } from '@/api/auth'
import * as attachmentsApi from '@/api/attachments'
import * as historyApi from '@/api/history'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { resetChatAccessBlocks } from '@/features/chats/chatAccessBlock'
import { ChatThread } from '@/features/chats/ChatThread'
import { WsProvider } from '@/features/ws/WsProvider'
import { useWs } from '@/features/ws/useWs'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { MockWebSocketServer } from '@/ws/mock/server'
import { server } from '../../../mocks/server'
import { registerMockAttachment, resetMockAttachments } from '../../../mocks/data/attachments'
import { INITIAL_CHAT_ID } from '../../../mocks/data/history'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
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

function HistoryCursorProbe() {
  const { client, snapshot } = useWs()
  return (
    <span data-testid="history-sync-cursor" hidden>
      {`${snapshot.history}:${client?.getSyncedCursor(INITIAL_CHAT_ID) ?? 0}`}
    </span>
  )
}

async function checkFullFieldEdits(field: HTMLInputElement, original: string) {
  const user = userEvent.setup()
  await user.click(field)
  field.setSelectionRange(2048, 2048)
  await user.keyboard('X')
  expect(field).toHaveValue(original)
  expect([field.selectionStart, field.selectionEnd]).toEqual([2048, 2048])

  field.setSelectionRange(2048, 2049)
  await user.paste('XY')
  expect(field).toHaveValue(original)
  expect([field.selectionStart, field.selectionEnd]).toEqual([2048, 2049])

  await user.paste('🚀')
  expect(field).toHaveValue(original.slice(0, 2048) + '🚀' + original.slice(2049))
}

function renderThread(
  auth: AuthContextValue,
  mockWs: MockWebSocketServer,
  onReadCommitted?: () => void,
  children?: ReactNode,
) {
  return render(
    <AuthContext.Provider value={auth}>
      <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
        <MemoryRouter>
          {children}
          <ChatThread
            chatId={INITIAL_CHAT_ID}
            peerUsername="bob_2"
            onReadCommitted={onReadCommitted}
          />
        </MemoryRouter>
      </WsProvider>
    </AuthContext.Provider>,
  )
}

function mockCompactWeb() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === `(width < ${BREAKPOINTS.desktop}px)`,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
  }))
}

describe('ChatThread', () => {
  beforeEach(() => {
    class MockIntersectionObserver {
      readonly callback: IntersectionObserverCallback

      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }

      observe(target: Element) {
        queueMicrotask(() => {
          this.callback(
            [
              {
                isIntersecting: true,
                target,
                intersectionRatio: 1,
                time: 0,
                boundingClientRect: target.getBoundingClientRect(),
                intersectionRect: new DOMRect(0, 0, 100, 100),
                rootBounds: null,
              },
            ],
            this as unknown as IntersectionObserver,
          )
        })
      }

      unobserve() {}

      disconnect() {}

      takeRecords(): IntersectionObserverEntry[] {
        return []
      }

      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = [0.6]
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetChatAccessBlocks()
    resetMockAttachments()
    vi.restoreAllMocks()
  })

  it('shows compact Web message actions only after activating a row', async () => {
    mockCompactWeb()
    const user = userEvent.setup()
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))

    const incoming = await screen.findByText('Да, договорились.')
    const row = incoming.closest('li') as HTMLElement
    const actionName = 'Действия с сообщением'
    expect(screen.queryByRole('button', { name: actionName })).not.toBeInTheDocument()

    await user.click(incoming)
    const trigger = within(row).getByRole('button', { name: actionName })
    expect(row).toHaveAttribute('data-message-actions-active', 'true')
    expect(incoming.parentElement).toHaveClass('outline-1', 'outline-[#B2E8EC]')
    expect(trigger).toHaveClass('size-11')
    expect(trigger.closest('[data-message-action-surface]')).toBe(
      incoming.closest('[data-message-action-surface]')?.nextElementSibling,
    )
    expect(within(row).queryByRole('button', { name: 'Ответить' })).not.toBeInTheDocument()

    const outgoing = screen.getByText('Увидимся вечером?')
    await user.click(outgoing)
    expect(row).not.toHaveAttribute('data-message-actions-active')
    expect(screen.getAllByRole('button', { name: actionName })).toHaveLength(1)
    expect(
      within(outgoing.closest('li') as HTMLElement).getByRole('button', { name: actionName }),
    ).toBeVisible()

    await user.click(screen.getByRole('heading', { name: 'bob_2' }))
    expect(screen.queryByRole('button', { name: actionName })).not.toBeInTheDocument()

    act(() => row.focus())
    await user.click(within(row).getByRole('button', { name: actionName }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Просто сохранить' })).toBeVisible()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(within(row).getByRole('button', { name: actionName })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(row).toHaveFocus()
    expect(screen.queryByRole('button', { name: actionName })).not.toBeInTheDocument()
  })

  it('only nudges the feed as far as needed if an activated action pill is clipped', async () => {
    mockCompactWeb()
    const user = userEvent.setup()
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))
    const message = await screen.findByText('Да, договорились.')
    const feed = await scrollThreadAwayFromBottom()
    feed.scrollTop = 100
    const pillTop = feed.getBoundingClientRect().bottom - 20
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.slot === 'compact-message-action-pill') {
        return new DOMRect(319, pillTop - (feed.scrollTop - 100), 44, 44)
      }
      return originalRect.call(this)
    })

    await user.click(message)
    const trigger = screen.getByRole('button', { name: 'Действия с сообщением' })
    const pill = trigger.parentElement
    expect(pill).toHaveClass('sticky', 'top-1', 'bottom-1')
    expect(feed.scrollTop).toBe(126)
    expect(pill?.getBoundingClientRect().bottom).toBeLessThan(feed.getBoundingClientRect().bottom)
  })

  it('keeps the active row and reminder open while using the portaled calendar', async () => {
    mockCompactWeb()
    const user = userEvent.setup()
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))

    const message = await screen.findByText('Да, договорились.')
    await user.click(message)
    await user.click(screen.getByRole('button', { name: 'Действия с сообщением' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Выбрать время' }))
    const reminder = await screen.findByRole('dialog', { name: 'Напомнить' })
    await user.click(within(reminder).getByRole('textbox', { name: 'Дата' }))
    await user.click(await screen.findByRole('button', { name: 'Следующий месяц' }))
    expect(screen.getByRole('group', { name: 'Календарь' })).toBeVisible()
    expect(reminder).toBeVisible()
    expect(message.closest('li')).toHaveAttribute('data-message-actions-active', 'true')
  })

  it('opens bookmarked context in a regular compact chat with actions and read receipts', async () => {
    mockCompactWeb()
    const user = userEvent.setup()
    const target = '20000000-0000-4000-8000-000000000006'
    const reads = vi.fn(() => new HttpResponse(null, { status: 204 }))
    server.use(http.post(`/chats/${INITIAL_CHAT_ID}/read`, reads))
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter initialEntries={['/later']}>
            <HistoryCursorProbe />
            <ChatThread
              chatId={INITIAL_CHAT_ID}
              peerUsername="bob_2"
              focusMessageId={target}
              backTo="later"
            />
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    const selected = await screen.findByText('Да, договорились.')
    expect(selected.closest('li')).toHaveAttribute('data-highlighted', 'true')
    expect(selected.parentElement).toHaveClass('outline-1', 'outline-[#B2E8EC]')
    expect(selected.parentElement).not.toHaveClass('ring-primary')
    expect(screen.getByLabelText('Сообщение')).toBeEnabled()
    expect(screen.queryByRole('link', { name: 'Открыть чат' })).not.toBeInTheDocument()
    await user.click(selected)
    expect(
      within(selected.closest('li')!).getByRole('button', { name: 'Действия с сообщением' }),
    ).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: 'К последним сообщениям' }))
    await waitFor(() => {
      expect(reads).toHaveBeenCalled()
      expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(true)
    })
  })

  it('renders compact typography, date, sender grouping and aligned bubbles', async () => {
    mockCompactWeb()
    const date = new Date(2026, 3, 4, 13, 27).toISOString()
    const messages = ['Входящее один', 'Входящее два', 'Исходящее три'].map((body, index) => ({
      id: `40000000-0000-4000-8000-00000000002${index}`,
      chat_id: INITIAL_CHAT_ID,
      seq: index + 1,
      sender_id: index === 2 ? ALICE.id : '00000000-0000-4000-8000-000000000002',
      body,
      created_at: date,
    }))
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages,
          next_before_seq: null,
          next_after_seq: 3,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
    )
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))
    const first = await screen.findByText('Входящее один')
    expect(first.parentElement).toHaveClass('text-base/6')
    expect(first.closest('li')?.previousElementSibling?.firstElementChild).toHaveClass('h-6')
    expect(first.closest('li')?.previousElementSibling).toHaveTextContent('04.04.2026')
    expect(screen.getByText('Входящее два').closest('li')).toHaveClass('mt-1')
    expect(screen.getByText('Исходящее три').closest('li')).toHaveClass('mt-4')
    expect(first.parentElement?.querySelector('time')?.parentElement).toHaveClass('text-[#94A3B8]')
    expect(screen.getByTestId('chat-thread-scroll')).toHaveClass('px-4', 'md:px-6')
    expect(screen.getByRole('link', { name: 'К списку чатов' }).querySelector('svg')).toHaveClass(
      'lucide-chevron-left',
      'text-[#38BDF8]',
    )
    expect(screen.queryByText('unknown')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Поиск по сообщениям' })).toBeVisible()

    const composer = screen.getByLabelText('Сообщение')
    expect(composer).toHaveClass('md:text-base', 'placeholder:text-[#94A3B8]')
    const send = screen.getByRole('button', { name: 'Отправить' })
    expect(send).toBeDisabled()
    await userEvent.type(composer, 'Готово')
    expect(send).toHaveClass('size-11', 'bg-linear-to-b', 'text-white')
    expect(send).not.toHaveClass('bg-none')
  })

  it('keeps the compact queued clock stable across a retry and uses canonical time after ACK', async () => {
    mockCompactWeb()
    const canonical = '2029-08-09T14:37:00.000Z'
    const mockWs = new MockWebSocketServer({
      senderId: ALICE.id,
      now: () => new Date(canonical),
      ackDelayMs: 550,
      newDelayMs: 600,
    })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    mockWs.failNextCommand({
      code: 'invalid_payload',
      message: 'bad body',
      retryable: false,
      request_type: 'message.send',
      client_msg_id: null,
    })
    renderThread(await authValue(), mockWs)
    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Сообщение'), 'Проверка часов')
    await user.click(screen.getByRole('button', { name: 'Отправить' }))
    const failed = await screen.findByRole('button', { name: 'Ошибка отправки' })
    const row = () => screen.getByText('Проверка часов').closest('li')!
    const clock = () => row().querySelector('time')
    const queuedTime = clock()?.dateTime
    expect(queuedTime).toMatch(/^20/)
    expect(queuedTime).not.toBe(canonical)
    expect(row().querySelector('[data-send-retry]')).toHaveClass('text-destructive')
    expect(screen.getByText('Проверка часов').parentElement).toHaveClass('border-[#A5E8F0]')
    expect(screen.getByText('Проверка часов').parentElement).not.toHaveClass('ring-2')
    expect(clock()?.parentElement).toHaveClass('text-[#94A3B8]')

    await user.click(failed)
    await user.click(within(row()).getByRole('button', { name: 'Повторить отправку' }))
    expect(clock()).toHaveAttribute('dateTime', queuedTime)
    expect(row().querySelector('svg.lucide-loader-circle')).toHaveClass('text-[#38BDF8]')
    await waitFor(() => expect(clock()).toHaveAttribute('dateTime', canonical))
    expect(mockWs.received[0]?.payload.client_msg_id).toBe(
      mockWs.received[1]?.payload.client_msg_id,
    )
    expect(mockWs.received[1]?.payload).not.toHaveProperty('queuedAt')
  })

  it('shows the muted compact loading composer then one centered empty prompt', async () => {
    mockCompactWeb()
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async () => {
        await gate
        return HttpResponse.json({
          messages: [],
          next_before_seq: null,
          next_after_seq: null,
          has_more_before: false,
          has_more_after: false,
        })
      }),
    )
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))
    const composer = screen.getByLabelText('Сообщение').parentElement
    expect(composer).toHaveClass('bg-[#EDF1F6]', '[&_.attachment-clip]:hidden!')
    expect(screen.getByRole('status', { name: 'Загрузка сообщений' })).toBeInTheDocument()
    finish()
    const prompt = await screen.findByText('Напишите первое сообщение')
    expect(prompt).toHaveClass('absolute', 'place-items-center')
    expect(screen.queryByText('Сообщения появятся в этом окне')).not.toBeInTheDocument()
    expect(composer).not.toHaveClass('bg-[#EDF1F6]')
    expect(screen.getByRole('button', { name: 'Прикрепить' })).toBeInTheDocument()
  })

  it('uses a single red phone notice for offline and online socket recovery, including search', async () => {
    mockCompactWeb()
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(await authValue(), mockWs)
    const offline = screen.getByText('Нет соединения')
    expect(offline).toHaveAttribute('data-slot', 'mobile-chat-offline-status')
    expect(offline.closest('header')).toContainElement(
      screen.getByRole('heading', { name: 'bob_2' }),
    )
    expect(offline).toHaveClass('text-center', 'text-[#EF4444]')
    const header = offline.closest('header')!
    fireEvent.click(within(header).getByRole('button', { name: 'Поиск по сообщениям' }))
    const searchNotice = screen.getByText('Нет соединения')
    expect(searchNotice.closest('header')).toBeNull()
    expect(searchNotice).toHaveAttribute('data-slot', 'mobile-chat-offline-status')
    expect(screen.getAllByText('Нет соединения')).toHaveLength(1)
    fireEvent.click(within(header).getByRole('button', { name: 'Закрыть поиск' }))

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    online.mockReturnValue(true)
    fireEvent(window, new Event('online'))
    expect(screen.queryByText('Нет соединения')).not.toBeInTheDocument()
    await act(async () => mockWs.disconnectAll(1006, 'test reconnect'))
    const reconnect = await screen.findByText(/Переподключение…/)
    expect(reconnect).toHaveClass('max-md:hidden')
    const recovering = await screen.findByText('Нет соединения')
    expect(recovering.closest('header')).toBe(header)
    expect(recovering.className).toBe(offline.className)
    expect(recovering).toHaveAttribute('data-slot', 'mobile-chat-offline-status')
    await waitFor(() => expect(screen.queryByText('Нет соединения')).not.toBeInTheDocument(), {
      timeout: 5000,
    })
  })

  it('keeps the compact connection notice available while History loads or fails', async () => {
    mockCompactWeb()
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async () => {
        await gate
        return HttpResponse.json({ code: 'history_unavailable', message: 'down' }, { status: 503 })
      }),
    )
    const ws = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(await authValue(), ws)
    expect(screen.getByRole('status', { name: 'Загрузка сообщений' })).toBeInTheDocument()
    expect(screen.getByText('Нет соединения', { exact: true })).toHaveAttribute(
      'data-slot',
      'mobile-chat-offline-status',
    )
    await waitFor(() => expect(ws.connections.size).toBeGreaterThan(0))

    release()
    expect(await screen.findByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    await act(async () => {
      online.mockReturnValue(true)
      window.dispatchEvent(new Event('online'))
      ws.disconnectAll(1006, 'test online socket recovery while History failed')
    })
    expect(await screen.findByText('Нет соединения', { exact: true })).toHaveAttribute(
      'data-slot',
      'mobile-chat-offline-status',
    )
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
  })

  it('restores outgoing status from a History receipt snapshot', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/receipts`, () =>
        HttpResponse.json({
          chat_id: INITIAL_CHAT_ID,
          members: [
            { user_id: ALICE.id, last_delivered_seq: 0, last_read_seq: 0 },
            {
              user_id: '00000000-0000-4000-8000-000000000002',
              last_delivered_seq: 5,
              last_read_seq: 5,
            },
          ],
        }),
      ),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    const bubble = (await screen.findByText('Увидимся вечером?')).closest('li')
    expect(bubble).toBeTruthy()
    expect(await within(bubble as HTMLElement).findByText('просмотрено')).toBeInTheDocument()
  })

  it('opens the decoded peer avatar without another fetch and restores focus', async () => {
    const peerId = '00000000-0000-4000-8000-000000000002'
    const avatarVersion = crypto.randomUUID()
    const getAvatar = vi.fn(
      () =>
        new HttpResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          headers: { 'Content-Type': 'image/png', 'Avatar-Version': avatarVersion },
        }),
    )
    server.use(http.get(`/users/${peerId}/avatar`, getAvatar))
    const user = userEvent.setup()
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    const thread = (chatId: string) => (
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <ChatThread
              chatId={chatId}
              peerId={peerId}
              peerUsername="bob_2"
              peerAvatarVersion={avatarVersion}
            />
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>
    )
    const { container, rerender } = render(thread(INITIAL_CHAT_ID))
    const avatar = await waitFor(() => {
      const image = container.querySelector('img[src^="blob:"]')
      expect(image).toBeInstanceOf(HTMLImageElement)
      return image as HTMLImageElement
    })
    expect(screen.queryByRole('button', { name: 'Открыть фото профиля: bob_2' })).toBeNull()
    Object.defineProperties(avatar, {
      naturalWidth: { value: 320 },
      naturalHeight: { value: 160 },
    })
    fireEvent.load(avatar)
    const trigger = screen.getByRole('button', { name: 'Открыть фото профиля: bob_2' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const viewer = await screen.findByRole('dialog', { name: 'Фото профиля: bob_2' })
    expect(within(viewer).getByRole('img', { name: 'Аватар пользователя bob_2' })).toHaveAttribute(
      'src',
      avatar.getAttribute('src'),
    )
    expect(within(viewer).queryByRole('button', { name: 'Скачать оригинал' })).toBeNull()
    const close = within(viewer).getByRole('button', { name: 'Закрыть просмотр фото' })
    await waitFor(() => expect(close).toHaveFocus())
    await user.tab()
    await waitFor(() => expect(close).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(viewer).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(getAvatar).toHaveBeenCalledTimes(1)

    class FakeCloseWatcher extends EventTarget {
      static active?: FakeCloseWatcher
      constructor() {
        super()
        FakeCloseWatcher.active = this
      }
      destroy() {
        if (FakeCloseWatcher.active === this) FakeCloseWatcher.active = undefined
      }
    }

    vi.stubGlobal('CloseWatcher', FakeCloseWatcher)
    document.documentElement.setAttribute('data-android-pilot', '')
    try {
      await user.keyboard(' ')
      const twaViewer = await screen.findByRole('dialog', { name: 'Фото профиля: bob_2' })
      expect(FakeCloseWatcher.active).toBeDefined()
      act(() => {
        FakeCloseWatcher.active!.dispatchEvent(new Event('close'))
      })
      await waitFor(() => expect(twaViewer).not.toBeInTheDocument())
      await waitFor(() => expect(trigger).toHaveFocus())
      expect(trigger).toBeInTheDocument()
    } finally {
      document.documentElement.removeAttribute('data-android-pilot')
    }

    await user.click(trigger)
    await screen.findByRole('dialog', { name: 'Фото профиля: bob_2' })
    await act(async () => rerender(thread('00000000-0000-4000-8000-000000000089')))
    expect(screen.queryByRole('dialog', { name: 'Фото профиля: bob_2' })).toBeNull()
    expect(trigger).not.toBeInTheDocument()
  })

  it('does not open a photo viewer for an avatar with a decode error', async () => {
    const peerId = '00000000-0000-4000-8000-000000000002'
    const avatarVersion = crypto.randomUUID()
    server.use(
      http.get(
        `/users/${peerId}/avatar`,
        () =>
          new HttpResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            headers: { 'Content-Type': 'image/png', 'Avatar-Version': avatarVersion },
          }),
      ),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    const { container } = render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <ChatThread
              chatId={INITIAL_CHAT_ID}
              peerId={peerId}
              peerUsername="bob_2"
              peerAvatarVersion={avatarVersion}
            />
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
    const avatar = await waitFor(() => {
      const image = container.querySelector('img[src^="blob:"]')
      expect(image).toBeInstanceOf(HTMLImageElement)
      return image as HTMLImageElement
    })
    fireEvent.error(avatar)
    expect(screen.getByText('B', { exact: true })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Открыть фото профиля: bob_2' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Фото профиля: bob_2' })).toBeNull()
  })

  it('shows only the sending message text in the photo viewer, after gallery navigation too', async () => {
    const caption = 'Первая строка.\nВторая <b>показывается как текст</b>.'
    const longPhotoSize = 700 * 1024
    function photo(id: string, file_name: string) {
      return { id, file_name, media_type: 'image/png', size_bytes: longPhotoSize }
    }
    const bobId = '00000000-0000-4000-8000-000000000002'
    const historyMessage = (id: string, seq: number, body: string) => ({
      id,
      chat_id: INITIAL_CHAT_ID,
      seq,
      sender_id: bobId,
      body,
      created_at: '2026-11-19T10:01:00Z',
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              ...historyMessage('20000000-0000-4000-8000-000000000001', 1, caption),
              attachments: [
                photo('60000000-0000-4000-8000-000000000001', 'one.png'),
                photo('60000000-0000-4000-8000-000000000002', 'two.png'),
              ],
            },
            historyMessage('20000000-0000-4000-8000-000000000002', 2, 'Текст другого сообщения'),
            {
              ...historyMessage('20000000-0000-4000-8000-000000000003', 3, '  \n  '),
              attachments: [photo('60000000-0000-4000-8000-000000000003', 'three.png')],
            },
          ],
          next_before_seq: null,
          next_after_seq: 3,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
      http.get(
        `/chats/${INITIAL_CHAT_ID}/attachments/:fileId`,
        () =>
          new HttpResponse(new Uint8Array(longPhotoSize), {
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
      ),
    )
    const user = userEvent.setup()
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    await user.click(await screen.findByRole('button', { name: 'Показать фото: one.png' }))
    const viewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    const captionRegion = within(viewer).getByRole('region', { name: 'Подпись к фото' })
    expect(captionRegion.textContent).toBe(caption)
    expect(captionRegion.querySelector('b')).toBeNull()
    expect(within(viewer).queryByText('Текст другого сообщения')).toBeNull()
    await user.click(within(viewer).getByRole('button', { name: 'Следующее фото' }))
    expect(within(viewer).getByText('2 из 2')).toBeInTheDocument()
    expect(captionRegion.textContent).toBe(caption)
    await user.click(within(viewer).getByRole('button', { name: 'Закрыть просмотр фото' }))

    await user.click(await screen.findByRole('button', { name: 'Показать фото: three.png' }))
    const anotherViewer = await screen.findByRole('dialog', { name: 'Просмотр фото' })
    expect(within(anotherViewer).queryByRole('region', { name: 'Подпись к фото' })).toBeNull()
  })

  it('keeps photo rows in the baseline layout without rolling back compact text rows', async () => {
    mockCompactWeb()
    const user = userEvent.setup()
    const photo = (num: number, has_thumbnail = false) => ({
      id: `60000000-0000-4000-8000-00000000000${num}`,
      file_name: `photo-${num}.png`,
      media_type: 'image/png',
      size_bytes: 4096,
      has_thumbnail,
    })
    const pdf = (num: number) => ({
      id: `60000000-0000-4000-8000-00000000000${num}`,
      file_name: `document-${num}.pdf`,
      media_type: 'application/pdf',
      size_bytes: 4096,
    })
    const message = (seq: number, body: string) => ({
      id: `20000000-0000-4000-8000-00000000000${seq}`,
      seq,
      body,
      chat_id: INITIAL_CHAT_ID,
      sender_id: '00000000-0000-4000-8000-000000000002',
      created_at: '2026-11-19T10:01:00Z',
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            { ...message(1, 'Подпись к фото'), attachments: [photo(1, true)] },
            { ...message(2, ''), attachments: [photo(2), photo(3)] },
            { ...message(3, 'Фото и документ'), attachments: [photo(4), pdf(5)] },
            message(4, 'Первый текст после фото'),
            message(5, 'Второй текст после фото'),
            { ...message(6, 'Только документ'), attachments: [pdf(6)] },
          ],
          next_before_seq: null,
          next_after_seq: 6,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
      http.get(`/chats/${INITIAL_CHAT_ID}/attachments/:fileId/thumbnail`, () =>
        HttpResponse.json({ code: 'not_found' }, { status: 404 }),
      ),
    )
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))

    const caption = await screen.findByText('Подпись к фото')
    const singleRow = caption.closest<HTMLElement>('[data-message-id]')!
    const singleBubble = caption.parentElement!
    expect(singleRow).toHaveClass('-mx-1')
    expect(singleBubble).toHaveClass('text-sm')
    expect(singleRow.querySelector('time')?.parentElement).toHaveClass('text-muted-foreground')
    expect(
      within(singleRow).getByRole('button', { name: 'Показать фото: photo-1.png' }),
    ).toBeVisible()
    expect(within(singleRow).getByRole('button', { name: 'Скачать: photo-1.png' })).toBeVisible()
    await user.click(caption)
    expect(singleBubble).toHaveClass('outline-1', 'outline-[#B2E8EC]')
    expect(singleBubble).not.toHaveClass('shadow-[0_2px_8px_rgba(56,189,248,0.12)]')
    expect(within(singleRow).getByRole('button', { name: 'Действия с сообщением' })).toBeVisible()

    const gallery = screen
      .getByRole('button', { name: 'Показать фото: photo-2.png' })
      .closest<HTMLElement>('[data-message-id]')!
    expect(gallery).toHaveClass('-mx-1', 'mt-2')
    expect(gallery.querySelector('[data-photo-bubble]')).toHaveClass('text-sm')
    expect(gallery.querySelector('time')?.parentElement).toHaveClass('bg-black/70', 'text-white')
    expect(
      within(gallery).getByRole('button', { name: 'Показать фото: photo-3.png' }),
    ).toBeVisible()

    const galleryActions = within(gallery).getByRole('button', { name: 'Действия с сообщением' })
    expect(galleryActions).toBeVisible()
    expect(galleryActions).toHaveClass('size-11')
    expect(galleryActions.closest('[data-photo-bubble]')).toBeNull()
    act(() => galleryActions.focus())
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menu', { name: 'Вернуться позже' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(galleryActions).toHaveFocus()

    const mixed = screen.getByText('Фото и документ')
    const mixedRow = mixed.closest<HTMLElement>('[data-message-id]')!
    expect(mixed.parentElement).toHaveClass('text-sm')
    expect(mixedRow).toHaveClass('-mx-1', 'mt-2')
    expect(
      within(mixedRow).getByRole('button', { name: 'Показать фото: photo-4.png' }),
    ).toBeVisible()
    expect(within(mixedRow).getByRole('button', { name: 'Скачать: document-5.pdf' })).toBeVisible()

    const nextText = screen.getByText('Первый текст после фото')
    expect(nextText.closest('[data-message-id]')).toHaveClass('mt-2')
    expect(nextText.closest('[data-message-id]')).not.toHaveClass('-mx-1')
    expect(nextText.parentElement).toHaveClass('text-base/6')
    const pureText = screen.getByText('Второй текст после фото')
    expect(pureText.closest('[data-message-id]')).toHaveClass('mt-1')
    await user.click(pureText)
    expect(pureText.parentElement).toHaveClass('shadow-[0_2px_8px_rgba(56,189,248,0.12)]')
    const document = screen.getByText('Только документ')
    expect(document.closest('[data-message-id]')).not.toHaveClass('-mx-1')
    expect(document.parentElement).toHaveClass('text-base/6')
  })

  it('updates outgoing ticks from the peer public delivered and read events', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    const bubble = (await screen.findByText('Увидимся вечером?')).closest('li')
    expect(bubble).toBeTruthy()
    const socket = await waitFor(() => {
      const current = Array.from(mockWs.connections)[0]
      expect(current).toBeDefined()
      return current!
    })
    const sendPeerReceipt = (type: 'message.delivered' | 'message.read') => {
      socket.serverMessage(
        JSON.stringify({
          type,
          id: crypto.randomUUID(),
          ts: '2026-11-08T12:00:00Z',
          payload: {
            chat_id: INITIAL_CHAT_ID,
            user_id: '00000000-0000-4000-8000-000000000002',
            seq: 5,
          },
        }),
      )
    }
    act(() => sendPeerReceipt('message.delivered'))
    expect(within(bubble as HTMLElement).getByText('доставлено')).toBeInTheDocument()
    act(() => sendPeerReceipt('message.read'))
    expect(within(bubble as HTMLElement).getByText('просмотрено')).toBeInTheDocument()
  })

  it('sends public read only after the hidden chat becomes active and visible', async () => {
    let hidden = true
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(false)

    hidden = false
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await waitFor(() => {
      expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(true)
    })
  })

  it('reads the visible tail before full history sync and waits for a WS gap to close', async () => {
    const observe = IntersectionObserver.prototype.observe
    vi.spyOn(IntersectionObserver.prototype, 'observe').mockImplementation(function (
      this: IntersectionObserver,
      target: Element,
    ) {
      if (Number((target as HTMLElement).dataset.seq) >= 994) observe.call(this, target)
    })

    const messages = Array.from({ length: 1000 }, (_, index) => {
      const seq = index + 1
      return {
        id: `40000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
        chat_id: INITIAL_CHAT_ID,
        seq,
        sender_id: '00000000-0000-4000-8000-000000000002',
        body: `Received #${seq}`,
        created_at: '2026-11-21T12:00:00Z',
      }
    })
    let releaseSync!: () => void
    const historySync = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const params = new URL(request.url).searchParams
        const after = params.get('after_seq')
        const before = params.get('before_seq')
        const limit = Number(params.get('limit'))
        if (after !== null) await historySync
        const page =
          after === null
            ? messages.filter(({ seq }) => before === null || seq < Number(before)).slice(-limit)
            : messages.filter(({ seq }) => seq > Number(after)).slice(0, limit)
        return HttpResponse.json({
          messages: page,
          has_more_before: (page[0]?.seq ?? 1) > 1,
          has_more_after: (page.at(-1)?.seq ?? messages.length) < messages.length,
          next_before_seq: page[0]?.seq ?? null,
          next_after_seq: page.at(-1)?.seq ?? null,
        })
      }),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 1000)
    const readSeqs = () =>
      mockWs.receivedReceipts
        .filter((event) => event.type === 'message.read')
        .map((event) => event.payload.seq)
    renderThread(auth, mockWs)

    try {
      expect(await screen.findByText('Received #951')).toBeInTheDocument()
      expect(screen.queryByText('Received #950')).not.toBeInTheDocument()
      await waitFor(() => expect(readSeqs()).toEqual([1000]))

      const connection = Array.from(mockWs.connections)[0]!
      mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 1003)
      await act(async () => {
        releaseSync()
        pushIncoming(connection, 1001, 'Received live #1001')
      })
      await waitFor(() => expect(readSeqs()).toEqual([1000, 1001]))

      await act(async () => pushIncoming(connection, 1003, 'Received out of order #1003'))
      expect(screen.getByText('Received out of order #1003')).toBeInTheDocument()
      expect(readSeqs()).toEqual([1000, 1001])

      await act(async () => pushIncoming(connection, 1002, 'Received late #1002'))
      await waitFor(() => expect(readSeqs()).toEqual([1000, 1001, 1003]))
    } finally {
      releaseSync()
    }
  })

  it('confirms a tall incoming row only after edge contact becomes a visible area', async () => {
    let report: ((width: number, height: number) => void) | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: IntersectionObserverCallback,
          options: IntersectionObserverInit = {},
        ) {
          this.callback = callback
          const threshold = options.threshold ?? 0
          // Blink stores observer thresholds as float32.
          this.thresholds = (Array.isArray(threshold) ? threshold : [threshold]).map(Math.fround)
        }

        readonly callback: IntersectionObserverCallback
        readonly thresholds: number[]

        observe(target: HTMLElement) {
          if (target.dataset.seq !== '2') return
          let previousThresholdIndex: number | undefined
          report = (width, height) => {
            const ratio = (width * height) / (100 * 1600)
            const thresholdIndex = this.thresholds.filter((threshold) => threshold <= ratio).length
            // The row stays isIntersecting=true after first touching the edge.
            // A browser reports again only when a configured threshold is crossed.
            if (previousThresholdIndex === thresholdIndex) return
            previousThresholdIndex = thresholdIndex
            this.callback(
              [
                {
                  target,
                  isIntersecting: true,
                  intersectionRatio: ratio,
                  intersectionRect: new DOMRect(0, 0, width, height),
                  boundingClientRect: new DOMRect(0, 0, 100, 1600),
                  rootBounds: null,
                  time: 0,
                },
              ],
              this as unknown as IntersectionObserver,
            )
          }
        }

        disconnect() {}
        unobserve() {}
        takeRecords(): IntersectionObserverEntry[] {
          return []
        }
      },
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    await waitFor(() => {
      expect(report).toBeDefined()
      expect(mockWs.receivedReceipts.some((event) => event.type === 'message.delivered')).toBe(true)
    })
    // MIN_VALUE underflows in float32; the configured threshold must survive it.
    expect(Math.fround(Number.MIN_VALUE)).toBe(0)
    await act(async () => report!(0, 100))
    expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(false)
    await act(async () => report!(100, 0))
    expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(false)
    await act(async () => report!(100, 400))
    await waitFor(() =>
      expect(mockWs.receivedReceipts).toContainEqual(
        expect.objectContaining({
          type: 'message.read',
          payload: { chat_id: INITIAL_CHAT_ID, seq: 2 },
        }),
      ),
    )
  })

  it('loads history and shows peer header', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    expect(await screen.findByRole('heading', { name: 'bob_2' })).toBeInTheDocument()
    expect(await screen.findByText('Привет, Боб!')).toBeInTheDocument()
    expect(screen.getByText('Да, договорились.')).toBeInTheDocument()
  })

  it('exposes Later menu with four options and saves without due', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    const menus = screen.getAllByRole('button', { name: 'Действия с сообщением' })
    expect(menus.length).toBeGreaterThan(0)
    await userEvent.click(menus[0]!)
    expect(screen.getByRole('menuitem', { name: 'Просто сохранить' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Через 1 час' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Вечером/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Выбрать время' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
    expect(await screen.findByText('Сохранено без срока')).toHaveAttribute('role', 'status')
  })

  it('shows loading then error with retry', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async () => {
        calls += 1
        await gate
        if (calls === 1) {
          return HttpResponse.json({ code: 'unknown_error', message: 'down' }, { status: 503 })
        }
        return HttpResponse.json({
          messages: [],
          next_before_seq: null,
          next_after_seq: null,
          has_more_before: false,
          has_more_after: false,
        })
      }),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    expect(screen.getByRole('status', { name: 'Загрузка сообщений' })).toBeInTheDocument()
    await act(async () => {
      release()
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось загрузить сообщения/i)
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText(/Напишите первое сообщение/i)).toBeInTheDocument()
  })

  it('sends a message over WebSocket and moves sending → sent', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Сообщение'), 'новое из теста')
    await user.click(screen.getByRole('button', { name: 'Отправить' }))

    const sentBubble = (await screen.findByText('новое из теста')).closest('li')
    expect(sentBubble).toBeTruthy()
    await waitFor(() => {
      expect(within(sentBubble as HTMLElement).getByText('отправлено')).toBeInTheDocument()
    })
    expect(mockWs.received).toHaveLength(1)
    expect(mockWs.received[0]?.payload.body).toBe('новое из теста')
  })

  it('keeps composer focus after Enter so the next keystroke types without re-click (#45 P2)', async () => {
    // jsdom: emulate desktop fine pointer (physical keyboard).
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query === '(hover: hover) and (pointer: fine)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const user = userEvent.setup()
    const composer = screen.getByLabelText('Сообщение')
    await user.click(composer)
    await user.keyboard('первая{Enter}')

    expect(await screen.findByText('первая')).toBeInTheDocument()
    expect(composer).toHaveFocus()

    await user.keyboard('вторая{Enter}')
    expect(await screen.findByText('вторая')).toBeInTheDocument()
    expect(composer).toHaveFocus()
    expect(mockWs.received.map((item) => item.payload.body)).toEqual(['первая', 'вторая'])
  })

  it('saves an acked message into Later mocks', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Сообщение'), 'сохранить после ack')
    await user.click(screen.getByRole('button', { name: 'Отправить' }))
    const sentBubble = (await screen.findByText('сохранить после ack')).closest('li')
    expect(sentBubble).toBeTruthy()
    await waitFor(() => {
      expect(within(sentBubble as HTMLElement).getByText('отправлено')).toBeInTheDocument()
    })
    await user.click(
      within(sentBubble as HTMLElement).getByRole('button', { name: 'Действия с сообщением' }),
    )
    await user.click(screen.getByRole('menuitem', { name: 'Просто сохранить' }))
    expect(await screen.findByText('Сохранено без срока')).toHaveAttribute('role', 'status')
  })

  it('uses the clock inside a dated bubble and puts the date in its own row', async () => {
    const createdAt = new Date(2026, 3, 4, 13, 27).toISOString()
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000022',
              chat_id: INITIAL_CHAT_ID,
              seq: 22,
              sender_id: ALICE.id,
              body: 'Сообщение из прошлой даты',
              created_at: createdAt,
            },
          ],
          next_before_seq: null,
          next_after_seq: 22,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
    )
    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))

    const row = (await screen.findByText('Сообщение из прошлой даты')).closest('li')
    expect(row?.querySelector('time')).toHaveTextContent(/^13:27$/)
    expect(row?.querySelector('time')).toHaveAttribute('dateTime', createdAt)
    expect(row?.previousElementSibling).toHaveTextContent('04.04.2026')
    expect(row?.previousElementSibling).not.toHaveClass('hidden')
  })

  it('shows failed status and retries with the same client_msg_id', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    mockWs.failNextCommand({
      code: 'invalid_payload',
      message: 'bad body',
      retryable: false,
      request_type: 'message.send',
      client_msg_id: null,
    })
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Сообщение'), 'повтор')
    await user.click(screen.getByRole('button', { name: 'Отправить' }))

    const bubble = (await screen.findByText('повтор')).closest('li')
    expect(bubble).toBeTruthy()
    const retryTrigger = await within(bubble as HTMLElement).findByRole('button', {
      name: 'Ошибка отправки',
    })
    const retry = within(bubble as HTMLElement).getByRole('button', { name: 'Повторить отправку' })
    expect(retryTrigger).toHaveAttribute('aria-expanded', 'false')
    expect(retry).toHaveClass('max-lg:hidden')
    expect(bubble?.querySelector('time')).toBeNull()
    expect(screen.queryByText(/(?:31\.12\.1969|01\.01\.1970)/)).not.toBeInTheDocument()

    // At the newest row a 28px card can extend below the feed's clip edge.
    const feed = screen.getByTestId('chat-thread-scroll')
    feed.scrollTop = 100
    vi.spyOn(feed, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 72, 375, 676))
    vi.spyOn(retry, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(169, 725 - (feed.scrollTop - 100), 180, 28),
    )
    await user.click(retryTrigger)
    expect(feed.scrollTop).toBe(107)
    expect(retry.getBoundingClientRect().bottom).toBeLessThan(feed.getBoundingClientRect().bottom)
    expect(retryTrigger).toHaveAttribute('aria-expanded', 'true')
    expect(retryTrigger).toHaveAttribute('aria-controls', retry.id)
    expect(retry).toHaveClass('max-lg:flex')
    expect(retry).toHaveTextContent('Повторить отправку')
    expect(mockWs.received).toHaveLength(1)

    await user.tab()
    expect(retry).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(retryTrigger).toHaveFocus()
    expect(retryTrigger).toHaveAttribute('aria-expanded', 'false')
    expect(mockWs.received).toHaveLength(1)

    await user.click(retryTrigger)
    await user.click(retry)

    await waitFor(() => {
      expect(mockWs.received.length).toBeGreaterThanOrEqual(2)
    })
    expect(mockWs.received[0]?.payload.client_msg_id).toBe(
      mockWs.received[1]?.payload.client_msg_id,
    )
  })

  it('keeps one bubble when a send dropped before ack is retried after reconnect (#149)', async () => {
    const auth = await authValue()
    // The first attempt is stored, but neither its ack nor its fan-out reaches the client.
    const mockWs = new MockWebSocketServer({
      senderId: ALICE.id,
      dropAcks: 1,
      newDelayMs: 30_000,
    })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Сообщение'), 'до обрыва')
    await user.click(screen.getByRole('button', { name: 'Отправить' }))

    const pendingBubble = (await screen.findByText('до обрыва')).closest('li')
    expect(within(pendingBubble as HTMLElement).getByText('отправляется')).toBeInTheDocument()
    expect(mockWs.storedMessages).toHaveLength(1)
    expect(screen.queryByText(/(?:31\.12\.1969|01\.01\.1970)/)).not.toBeInTheDocument()

    await act(async () => {
      mockWs.disconnectAll(1001, 'server restart')
    })
    expect(within(pendingBubble as HTMLElement).getByText('отправляется')).toBeInTheDocument()

    await waitFor(() => expect(mockWs.received).toHaveLength(2), { timeout: 4_000 })
    await waitFor(() => {
      const bubbles = screen.getAllByText('до обрыва')
      expect(bubbles).toHaveLength(1)
      const confirmedBubble = bubbles[0]?.closest('li')
      expect(within(confirmedBubble as HTMLElement).getByText('отправлено')).toBeInTheDocument()
      expect(confirmedBubble?.querySelector('time')).toHaveAttribute(
        'datetime',
        mockWs.storedMessages[0]?.createdAt,
      )
    })
    expect(mockWs.received[1]?.payload).toEqual(mockWs.received[0]?.payload)
    expect(mockWs.received[1]?.id).not.toBe(mockWs.received[0]?.id)
    expect(mockWs.storedMessages).toHaveLength(1)
  }, 10_000)

  it('loads older messages when scrolled to the top', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        const before = url.searchParams.get('before_seq')
        if (before === '4') {
          return HttpResponse.json({
            messages: [
              {
                id: '20000000-0000-4000-8000-000000000001',
                chat_id: INITIAL_CHAT_ID,
                seq: 1,
                sender_id: ALICE.id,
                body: 'Привет, Боб!',
                created_at: '2026-11-01T11:01:00Z',
              },
              {
                id: '20000000-0000-4000-8000-000000000002',
                chat_id: INITIAL_CHAT_ID,
                seq: 2,
                sender_id: '00000000-0000-4000-8000-000000000002',
                body: 'Привет, Алиса!',
                created_at: '2026-11-01T11:02:00Z',
              },
              {
                id: '20000000-0000-4000-8000-000000000003',
                chat_id: INITIAL_CHAT_ID,
                seq: 3,
                sender_id: ALICE.id,
                body: 'Как дела?',
                created_at: '2026-11-01T11:03:00Z',
              },
            ],
            next_before_seq: null,
            next_after_seq: 3,
            has_more_before: false,
            has_more_after: true,
          })
        }
        return HttpResponse.json({
          messages: [
            {
              id: '20000000-0000-4000-8000-000000000004',
              chat_id: INITIAL_CHAT_ID,
              seq: 4,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'Всё хорошо.',
              created_at: '2026-11-01T11:04:00Z',
            },
            {
              id: '20000000-0000-4000-8000-000000000005',
              chat_id: INITIAL_CHAT_ID,
              seq: 5,
              sender_id: ALICE.id,
              body: 'Увидимся вечером?',
              created_at: '2026-11-01T11:05:00Z',
            },
            {
              id: '20000000-0000-4000-8000-000000000006',
              chat_id: INITIAL_CHAT_ID,
              seq: 6,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'Да, договорились.',
              created_at: '2026-11-01T11:06:00Z',
            },
          ],
          next_before_seq: 4,
          next_after_seq: null,
          has_more_before: true,
          has_more_after: false,
        })
      }),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    const latestMessage = await screen.findByText('Да, договорились.')
    expect(screen.queryByText('Привет, Боб!')).not.toBeInTheDocument()

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    expect(await screen.findByText('Привет, Боб!')).toBeInTheDocument()
    expect(screen.getByText('Да, договорились.')).toBe(latestMessage)
  })

  it('marks the highest visible confirmed seq as read and notifies the list', async () => {
    const readBodies: unknown[] = []
    server.use(
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, async ({ request }) => {
        readBodies.push(await request.json())
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const onRead = vi.fn()
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs, onRead)

    await screen.findByText('Да, договорились.')
    await waitFor(() => {
      expect(readBodies.length).toBeGreaterThan(0)
    })
    expect(readBodies.at(-1)).toEqual({ seq: 6 })
    await waitFor(() => {
      expect(onRead).toHaveBeenCalled()
    })
  })

  it('queues the next mark-read while a previous POST is in flight', async () => {
    const readBodies: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let readCalls = 0
    server.use(
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, async ({ request }) => {
        readCalls += 1
        const body = (await request.json()) as { seq: number }
        readBodies.push(body.seq)
        if (readCalls === 1) await firstGate
        return new HttpResponse(null, { status: 204 })
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: 'm1',
              chat_id: INITIAL_CHAT_ID,
              seq: 1,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'one',
              created_at: '2026-11-19T10:00:00Z',
            },
            {
              id: 'm2',
              chat_id: INITIAL_CHAT_ID,
              seq: 2,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'two',
              created_at: '2026-11-19T10:01:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 2,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderThread(auth, mockWs)

    await screen.findByText('two')
    await waitFor(() => expect(readBodies).toContain(2))

    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      connection.serverMessage(
        JSON.stringify({
          type: 'message.new',
          id: '50000000-0000-4000-8000-000000000003',
          ts: '2026-11-19T10:02:00Z',
          payload: {
            chat_id: INITIAL_CHAT_ID,
            client_msg_id: '30000000-0000-4000-8000-000000000003',
            message_id: '40000000-0000-4000-8000-000000000003',
            sender_id: '00000000-0000-4000-8000-000000000002',
            seq: 3,
            body: 'three',
            created_at: '2026-11-19T10:02:00Z',
          },
        }),
      )
    })
    expect(await screen.findByText('three')).toBeInTheDocument()

    await act(async () => {
      releaseFirst()
    })
    await waitFor(() => {
      expect(readBodies.at(-1)).toBe(3)
    })
  })

  it('does not render WS cache below the REST history window', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: 'm50',
              chat_id: INITIAL_CHAT_ID,
              seq: 50,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'page-start',
              created_at: '2026-11-19T12:00:00Z',
            },
            {
              id: 'm51',
              chat_id: INITIAL_CHAT_ID,
              seq: 51,
              sender_id: '00000000-0000-4000-8000-000000000002',
              body: 'page-end',
              created_at: '2026-11-19T12:01:00Z',
            },
          ],
          next_before_seq: 50,
          next_after_seq: 51,
          has_more_before: true,
          has_more_after: false,
        }),
      ),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 51)
    renderThread(auth, mockWs)

    expect(await screen.findByText('page-start')).toBeInTheDocument()
    expect(screen.getByText('page-end')).toBeInTheDocument()

    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      connection.serverMessage(
        JSON.stringify({
          type: 'message.new',
          id: '50000000-0000-4000-8000-000000000001',
          ts: '2026-11-19T09:00:00Z',
          payload: {
            chat_id: INITIAL_CHAT_ID,
            client_msg_id: '30000000-0000-4000-8000-000000000001',
            message_id: '40000000-0000-4000-8000-000000000001',
            sender_id: '00000000-0000-4000-8000-000000000002',
            seq: 1,
            body: 'ancient-from-cache',
            created_at: '2026-11-19T09:00:00Z',
          },
        }),
      )
    })

    expect(screen.queryByText('ancient-from-cache')).not.toBeInTheDocument()
    expect(screen.getByText('page-start')).toBeInTheDocument()
  })

  it('shows connection banner while reconnecting', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    await act(async () => {
      mockWs.disconnectAll(1013, 'mock disconnect')
    })

    expect(await screen.findAllByText(/Переподключение/i)).not.toHaveLength(0)
  })

  it('posts read only through a visible seq after History confirms the gap', async () => {
    const markChatRead = vi.spyOn(historyApi, 'markChatRead')
    type Observed = {
      target: Element
      callback: IntersectionObserverCallback
      observer: IntersectionObserver
    }
    const observed: Observed[] = []

    class SelectiveIntersectionObserver {
      readonly callback: IntersectionObserverCallback

      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }

      observe(target: Element) {
        observed.push({
          target,
          callback: this.callback,
          observer: this as unknown as IntersectionObserver,
        })
      }

      unobserve() {}

      disconnect() {}

      takeRecords(): IntersectionObserverEntry[] {
        return []
      }

      readonly root = null
      readonly rootMargin = ''
      readonly thresholds = [0.6]
    }

    vi.stubGlobal('IntersectionObserver', SelectiveIntersectionObserver)

    const revealSeqs = (seqs: number[], intersectsArea = true) => {
      const want = new Set(seqs)
      const byCallback = new Map<
        IntersectionObserverCallback,
        { observer: IntersectionObserver; entries: IntersectionObserverEntry[] }
      >()
      for (const item of observed) {
        const seq = Number((item.target as HTMLElement).dataset.seq)
        if (!want.has(seq)) continue
        const bucket = byCallback.get(item.callback) ?? {
          observer: item.observer,
          entries: [],
        }
        bucket.entries.push({
          isIntersecting: true,
          target: item.target,
          intersectionRatio: 1,
          time: 0,
          boundingClientRect: item.target.getBoundingClientRect(),
          intersectionRect: new DOMRect(0, 0, intersectsArea ? 100 : 0, 100),
          rootBounds: null,
        } as IntersectionObserverEntry)
        byCallback.set(item.callback, bucket)
      }
      for (const [callback, bucket] of byCallback) {
        callback(bucket.entries, bucket.observer)
      }
    }

    const bobId = '00000000-0000-4000-8000-000000000002'
    let syncedThrough = 2
    let releaseThreadHistory!: () => void
    const threadHistoryGate = new Promise<void>((resolve) => {
      releaseThreadHistory = resolve
    })
    const readBodies: number[] = []

    const historyMessage = (seq: number, body: string) => ({
      id: `20000000-0000-4000-8000-00000000000${seq}`,
      chat_id: INITIAL_CHAT_ID,
      seq,
      sender_id: bobId,
      body,
      created_at: `2026-11-19T10:0${seq}:00Z`,
    })

    // Control the two History consumers independently of the HTTP interceptor:
    // the rendered page waits on the gate, while WS recovery pages can finish.
    vi.spyOn(historyApi, 'getMessageHistory').mockImplementation(
      async (_chatId, _token, options = {}) => {
        if (options.afterSeq !== undefined) {
          const messages = []
          for (let seq = options.afterSeq + 1; seq <= syncedThrough; seq += 1) {
            if (seq === 3 || seq === 4) continue
            messages.push(historyMessage(seq, `msg-${seq}`))
          }
          return {
            messages,
            next_before_seq: messages[0]?.seq ?? null,
            next_after_seq: messages.at(-1)?.seq ?? null,
            has_more_before: false,
            has_more_after: false,
          }
        }
        await threadHistoryGate
        return {
          messages: [historyMessage(1, 'msg-1'), historyMessage(2, 'msg-2')],
          next_before_seq: null,
          next_after_seq: 2,
          has_more_before: false,
          has_more_after: false,
        }
      },
    )
    markChatRead.mockImplementation(async (_chatId, seq) => {
      readBodies.push(seq)
    })

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 2)
    renderThread(auth, mockWs, undefined, <HistoryCursorProbe />)

    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      connection.serverMessage(
        JSON.stringify({
          type: 'message.new',
          id: '50000000-0000-4000-8000-000000000005',
          ts: '2026-11-19T10:05:00Z',
          payload: {
            chat_id: INITIAL_CHAT_ID,
            client_msg_id: '30000000-0000-4000-8000-000000000005',
            message_id: historyMessage(5, 'msg-5').id,
            sender_id: bobId,
            seq: 5,
            body: 'msg-5',
            created_at: '2026-11-19T10:05:00Z',
          },
        }),
      )
    })

    await act(async () => {
      releaseThreadHistory()
    })
    expect(await screen.findByText('msg-5')).toBeInTheDocument()
    expect(screen.getByText('msg-1')).toBeInTheDocument()
    expect(screen.getByText('msg-2')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('history-sync-cursor')).toHaveTextContent('ready:2'),
    )

    await act(async () => {
      revealSeqs([5], false)
    })
    expect(markChatRead).not.toHaveBeenCalled()
    expect(mockWs.receivedReceipts.some((event) => event.type === 'message.read')).toBe(false)

    await act(async () => {
      revealSeqs([5])
    })
    expect(markChatRead).not.toHaveBeenCalled()
    expect(readBodies).toEqual([])

    syncedThrough = 5
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 5)
    await act(async () => {
      mockWs.disconnectAll(1013, 'mock disconnect for catch-up')
    })
    await waitFor(
      () => expect(screen.getByTestId('history-sync-cursor')).toHaveTextContent('ready:5'),
      { timeout: 5_000 },
    )
    await waitFor(() => expect(readBodies).toEqual([5]))
  }, 10_000)

  const LIST_TOP = 0
  const LIST_BOTTOM = 400

  function stubRect(
    el: Element,
    rect: { top: number; bottom: number; left?: number; right?: number },
  ) {
    const left = rect.left ?? 0
    const right = rect.right ?? 300
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      x: left,
      y: rect.top,
      top: rect.top,
      bottom: rect.bottom,
      left,
      right,
      width: right - left,
      height: rect.bottom - rect.top,
      toJSON() {
        return {}
      },
    } as DOMRect)
  }

  async function scrollThreadAwayFromBottom() {
    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: LIST_BOTTOM })
    stubRect(scroller, { top: LIST_TOP, bottom: LIST_BOTTOM })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    return scroller
  }

  async function flushChipLayout() {
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
    })
  }

  type RowPlacement = 'below' | 'inside' | 'above' | 'partial-bottom'

  async function placeRows(placements: Record<string, RowPlacement>) {
    const scroller = screen.getByTestId('chat-thread-scroll')
    stubRect(scroller, { top: LIST_TOP, bottom: LIST_BOTTOM })
    for (const [body, place] of Object.entries(placements)) {
      const row = screen.getByText(body).closest('li')
      expect(row).toBeTruthy()
      const rect =
        place === 'below'
          ? { top: LIST_BOTTOM, bottom: LIST_BOTTOM + 40 }
          : place === 'partial-bottom'
            ? { top: LIST_BOTTOM - 20, bottom: LIST_BOTTOM + 20 }
            : place === 'above'
              ? { top: LIST_TOP - 40, bottom: LIST_TOP - 8 }
              : { top: 120, bottom: 160 }
      stubRect(row as HTMLElement, rect)
    }
    await flushChipLayout()
  }

  function pushMessageNew(
    connection: { serverMessage: (raw: string) => void },
    {
      seq,
      body,
      senderId,
      messageId,
    }: { seq: number; body: string; senderId: string; messageId?: string },
  ) {
    const suffix = String(seq).padStart(12, '0')
    const id = messageId ?? `40000000-0000-4000-8000-${suffix}`
    const timestamp = new Date(Date.UTC(2026, 10, 21, 12, 0, seq)).toISOString()
    connection.serverMessage(
      JSON.stringify({
        type: 'message.new',
        id: `50000000-0000-4000-8000-${suffix}`,
        ts: timestamp,
        payload: {
          chat_id: INITIAL_CHAT_ID,
          client_msg_id: `30000000-0000-4000-8000-${suffix}`,
          message_id: id,
          sender_id: senderId,
          seq,
          body,
          created_at: timestamp,
        },
      }),
    )
  }

  function pushIncoming(
    connection: { serverMessage: (raw: string) => void },
    seq: number,
    body: string,
    messageId?: string,
  ) {
    pushMessageNew(connection, {
      seq,
      body,
      senderId: '00000000-0000-4000-8000-000000000002',
      messageId,
    })
  }

  it('1a · chip for late incoming seq=21 below fold via message.new after own seq=22', async () => {
    const gapIncomingId = '40000000-0000-4000-8000-000000000021'
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000020',
              chat_id: INITIAL_CHAT_ID,
              seq: 20,
              sender_id: ALICE.id,
              body: 'mine-seq-20',
              created_at: '2026-11-21T12:20:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 20,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 20)
    renderThread(auth, mockWs)

    expect(await screen.findByText('mine-seq-20')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      pushMessageNew(connection, {
        seq: 22,
        body: 'mine-seq-22',
        senderId: ALICE.id,
        messageId: '40000000-0000-4000-8000-000000000022',
      })
    })
    expect(await screen.findByText('mine-seq-22')).toBeInTheDocument()

    await scrollThreadAwayFromBottom()
    await act(async () => {
      pushIncoming(connection, 21, 'gap-incoming-ws', gapIncomingId)
    })
    expect(await screen.findByText('gap-incoming-ws')).toBeInTheDocument()
    await placeRows({ 'gap-incoming-ws': 'below', 'mine-seq-22': 'below', 'mine-seq-20': 'inside' })
    expect(await screen.findByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    const divider = screen.getByRole('separator', { name: 'Новые сообщения' })
    const incomingRow = screen.getByText('gap-incoming-ws').closest('li')
    expect(divider.closest('li')?.nextElementSibling).toBe(incomingRow)
    expect(divider.closest('li')).toHaveClass('lg:hidden')
  })

  it('1b · chip for late incoming seq=21 below fold via after_seq after reconnect', async () => {
    const bobId = '00000000-0000-4000-8000-000000000002'
    const gapIncomingId = '40000000-0000-4000-8000-000000000031'
    let afterSeqCatchUp: Array<{
      id: string
      chat_id: string
      seq: number
      sender_id: string
      body: string
      created_at: string
    }> = []
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        const afterRaw = url.searchParams.get('after_seq')
        if (afterRaw != null) {
          const after = Number(afterRaw)
          const messages = afterSeqCatchUp.filter((item) => item.seq > after)
          const nextAfter =
            messages.length > 0 ? Math.max(...messages.map((item) => item.seq)) : after
          return HttpResponse.json({
            messages,
            next_before_seq: messages[0]?.seq ?? null,
            next_after_seq: nextAfter,
            has_more_before: false,
            has_more_after: false,
          })
        }
        return HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000030',
              chat_id: INITIAL_CHAT_ID,
              seq: 20,
              sender_id: ALICE.id,
              body: 'mine-seq-20',
              created_at: '2026-11-21T12:20:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 20,
          has_more_before: false,
          has_more_after: false,
        })
      }),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 20)
    renderThread(auth, mockWs)

    expect(await screen.findByText('mine-seq-20')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      pushMessageNew(connection, {
        seq: 22,
        body: 'mine-seq-22',
        senderId: ALICE.id,
        messageId: '40000000-0000-4000-8000-000000000032',
      })
    })
    expect(await screen.findByText('mine-seq-22')).toBeInTheDocument()

    await scrollThreadAwayFromBottom()
    afterSeqCatchUp = [
      {
        id: gapIncomingId,
        chat_id: INITIAL_CHAT_ID,
        seq: 21,
        sender_id: bobId,
        body: 'gap-incoming-after-seq',
        created_at: '2026-11-21T12:21:00Z',
      },
    ]
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 22)
    await act(async () => {
      mockWs.disconnectAll(1013, 'mock disconnect for after_seq gap')
    })
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0), { timeout: 5_000 })
    await waitFor(() => expect(screen.queryByText(/Переподключение/i)).not.toBeInTheDocument(), {
      timeout: 5_000,
    })
    expect(await screen.findByText('gap-incoming-after-seq')).toBeInTheDocument()
    await placeRows({
      'gap-incoming-after-seq': 'below',
      'mine-seq-22': 'below',
      'mine-seq-20': 'inside',
    })
    expect(await screen.findByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
  })

  it('2 · chip stays hidden for inside / partial-bottom / above placements', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000050',
              chat_id: INITIAL_CHAT_ID,
              seq: 1,
              sender_id: ALICE.id,
              body: 'anchor-mine',
              created_at: '2026-11-21T12:00:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 1,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 1)
    renderThread(auth, mockWs)
    expect(await screen.findByText('anchor-mine')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    await scrollThreadAwayFromBottom()
    const connection = Array.from(mockWs.connections)[0]!

    for (const [body, place, seq] of [
      ['inside-incoming', 'inside', 2],
      ['partial-incoming', 'partial-bottom', 3],
      ['above-incoming', 'above', 4],
    ] as const) {
      await act(async () => {
        pushIncoming(connection, seq, body)
      })
      expect(await screen.findByText(body)).toBeInTheDocument()
      await placeRows({ [body]: place, 'anchor-mine': 'inside' })
      expect(screen.queryByRole('button', { name: 'Новые сообщения' })).not.toBeInTheDocument()
    }
  })

  it('2b · visible incoming does not clear chip already shown for below-fold message', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000060',
              chat_id: INITIAL_CHAT_ID,
              seq: 1,
              sender_id: ALICE.id,
              body: 'anchor-mine',
              created_at: '2026-11-21T12:00:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 1,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 1)
    renderThread(auth, mockWs)
    expect(await screen.findByText('anchor-mine')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    await scrollThreadAwayFromBottom()
    const connection = Array.from(mockWs.connections)[0]!

    await act(async () => {
      pushIncoming(connection, 2, 'below-incoming')
    })
    expect(await screen.findByText('below-incoming')).toBeInTheDocument()
    await placeRows({ 'below-incoming': 'below', 'anchor-mine': 'inside' })
    await waitFor(async () => {
      await placeRows({ 'below-incoming': 'below', 'anchor-mine': 'inside' })
      expect(screen.getByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    })

    await act(async () => {
      pushIncoming(connection, 3, 'visible-incoming')
    })
    expect(await screen.findByText('visible-incoming')).toBeInTheDocument()
    await placeRows({
      'below-incoming': 'below',
      'visible-incoming': 'inside',
      'anchor-mine': 'inside',
    })
    expect(screen.getByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
  })

  it('3 · before_seq prepend hides chip; WS below fold during before_seq shows it', async () => {
    let releaseBefore!: () => void
    const beforeGate = new Promise<void>((resolve) => {
      releaseBefore = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        const before = url.searchParams.get('before_seq')
        if (before === '2') {
          await beforeGate
          return HttpResponse.json({
            messages: [
              {
                id: '20000000-0000-4000-8000-000000000001',
                chat_id: INITIAL_CHAT_ID,
                seq: 1,
                sender_id: '00000000-0000-4000-8000-000000000002',
                body: 'old-incoming-page',
                created_at: '2026-11-21T11:00:00Z',
              },
            ],
            next_before_seq: null,
            next_after_seq: 1,
            has_more_before: false,
            has_more_after: true,
          })
        }
        return HttpResponse.json({
          messages: Array.from({ length: 5 }, (_, index) => {
            const seq = index + 2
            return {
              id: `20000000-0000-4000-8000-00000000000${seq}`,
              chat_id: INITIAL_CHAT_ID,
              seq,
              sender_id: ALICE.id,
              body: `mine-${seq}`,
              created_at: `2026-11-21T12:${String(seq).padStart(2, '0')}:00Z`,
            }
          }),
          next_before_seq: 2,
          next_after_seq: null,
          has_more_before: true,
          has_more_after: false,
        })
      }),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    expect(await screen.findByText('mine-6')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 4000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: LIST_BOTTOM })
    stubRect(scroller, { top: LIST_TOP, bottom: LIST_BOTTOM })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      pushIncoming(connection, 7, 'fresh-during-before')
    })
    expect(await screen.findByText('fresh-during-before')).toBeInTheDocument()

    await act(async () => {
      releaseBefore()
    })
    expect(await screen.findByText('old-incoming-page')).toBeInTheDocument()
    await waitFor(async () => {
      await placeRows({
        'old-incoming-page': 'above',
        'fresh-during-before': 'below',
        'mine-6': 'inside',
      })
      expect(screen.getByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    })
  })

  it('4 · chip click / manual bottom hide; same id after re-scroll keeps chip hidden', async () => {
    const messageId = '40000000-0000-4000-8000-000000000041'
    let afterSeqCatchUp: Array<{
      id: string
      chat_id: string
      seq: number
      sender_id: string
      body: string
      created_at: string
    }> = []
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        const afterRaw = url.searchParams.get('after_seq')
        if (afterRaw != null) {
          const after = Number(afterRaw)
          const messages = afterSeqCatchUp.filter((item) => item.seq > after)
          const nextAfter =
            messages.length > 0 ? Math.max(...messages.map((item) => item.seq)) : after
          return HttpResponse.json({
            messages,
            next_before_seq: messages[0]?.seq ?? null,
            next_after_seq: nextAfter,
            has_more_before: false,
            has_more_after: false,
          })
        }
        return HttpResponse.json({
          messages: [
            {
              id: '40000000-0000-4000-8000-000000000040',
              chat_id: INITIAL_CHAT_ID,
              seq: 1,
              sender_id: ALICE.id,
              body: 'only-mine',
              created_at: '2026-11-21T12:00:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 1,
          has_more_before: false,
          has_more_after: false,
        })
      }),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, () => new HttpResponse(null, { status: 204 })),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 1)
    renderThread(auth, mockWs)

    expect(await screen.findByText('only-mine')).toBeInTheDocument()
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))
    const scroller = await scrollThreadAwayFromBottom()

    const connection = Array.from(mockWs.connections)[0]!
    await act(async () => {
      pushIncoming(connection, 2, 'same-incoming', messageId)
    })
    expect(await screen.findByText('same-incoming')).toBeInTheDocument()
    await placeRows({ 'same-incoming': 'below', 'only-mine': 'inside' })
    expect(await screen.findByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    expect(screen.getAllByText('same-incoming')).toHaveLength(1)

    afterSeqCatchUp = [
      {
        id: messageId,
        chat_id: INITIAL_CHAT_ID,
        seq: 2,
        sender_id: '00000000-0000-4000-8000-000000000002',
        body: 'same-incoming',
        created_at: '2026-11-21T12:02:00Z',
      },
    ]
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 2)
    await act(async () => {
      mockWs.disconnectAll(1013, 'mock disconnect for rest twin')
    })
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0), { timeout: 5_000 })
    await waitFor(() => expect(screen.queryByText(/Переподключение/i)).not.toBeInTheDocument(), {
      timeout: 5_000,
    })
    expect(screen.getAllByText('same-incoming')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    const liveConnection = Array.from(mockWs.connections)[0]!

    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: LIST_BOTTOM })
    await act(async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Новые сообщения' }))
    })
    expect(screen.queryByRole('button', { name: 'Новые сообщения' })).not.toBeInTheDocument()
    expect(scroller.scrollTop).toBe(scroller.scrollHeight)
    expect(screen.getByRole('separator', { name: 'Новые сообщения' })).toBeInTheDocument()

    await scrollThreadAwayFromBottom()
    await act(async () => {
      pushIncoming(liveConnection, 2, 'same-incoming', messageId)
    })
    await placeRows({ 'same-incoming': 'below', 'only-mine': 'inside' })
    expect(screen.getAllByText('same-incoming')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Новые сообщения' })).not.toBeInTheDocument()

    // Снова у низа: новое входящее — автопрокрутка, без chip.
    await act(async () => {
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await act(async () => {
      pushIncoming(liveConnection, 3, 'tail-incoming')
    })
    expect(await screen.findByText('tail-incoming')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Новые сообщения' })).not.toBeInTheDocument()

    await scrollThreadAwayFromBottom()
    await act(async () => {
      pushIncoming(liveConnection, 4, 'manual-hide-setup')
    })
    await placeRows({ 'manual-hide-setup': 'below' })
    expect(await screen.findByRole('button', { name: 'Новые сообщения' })).toBeInTheDocument()
    await act(async () => {
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(screen.queryByRole('button', { name: 'Новые сообщения' })).not.toBeInTheDocument()
  })

  it('keeps and sends a 4096 code-point message that contains an emoji (#417)', async () => {
    const body = `🙂${'Ж'.repeat(4094)}Ω`
    expect([...body]).toHaveLength(4096)
    expect(body.length).toBe(4097)

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(auth, mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const composer = screen.getByLabelText('Сообщение')
    fireEvent.change(composer, { target: { value: body } })
    expect(composer).toHaveValue(body)
    expect([...(composer as HTMLInputElement).value].at(-1)).toBe('Ω')
    await checkFullFieldEdits(composer as HTMLInputElement, body)
    fireEvent.change(composer, { target: { value: body } })

    await userEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(mockWs.received).toHaveLength(1))
    expect(mockWs.received[0]?.payload.body).toBe(body)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('clips composer input to 4096 code points without using UTF-16 maxLength (#417)', async () => {
    const over = `🙂${'Ж'.repeat(4095)}Ω`
    const clipped = `🙂${'Ж'.repeat(4095)}`
    expect([...over]).toHaveLength(4097)

    renderThread(await authValue(), new MockWebSocketServer({ senderId: ALICE.id }))
    await screen.findByText('Да, договорились.')

    const composer = screen.getByLabelText('Сообщение') as HTMLInputElement
    fireEvent.change(composer, { target: { value: over } })
    expect(composer.maxLength).toBe(-1)
    expect(composer).toHaveValue(clipped)
    expect([...composer.value]).toHaveLength(4096)
  })

  it('keeps and sends a 4096 code-point photo caption that contains an emoji (#417)', async () => {
    const caption = `🙂${'Ж'.repeat(4094)}Ω`
    const photo = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', {
      type: 'image/png',
    })
    const uploaded = registerMockAttachment(
      INITIAL_CHAT_ID,
      ALICE.id,
      photo.name,
      'image/png',
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
    )
    vi.spyOn(attachmentsApi, 'uploadAttachment').mockResolvedValue(uploaded)
    const user = userEvent.setup()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, 6)
    renderThread(await authValue(), mockWs)

    await screen.findByText('Да, договорились.')
    await waitFor(() => expect(mockWs.connections.size).toBeGreaterThan(0))

    const attach = await screen.findByRole('button', { name: 'Прикрепить' })
    await waitFor(() => expect(attach).toBeEnabled())
    await user.click(attach)
    await user.click(await screen.findByRole('button', { name: 'Фото' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Отправить медиа' }))
    const input = dialog.getByTestId('attachment-input')
    await waitFor(() => expect(input).toBeEnabled())
    await user.upload(input, photo)
    await waitFor(() =>
      expect(dialog.getByRole('button', { name: 'Отправить вложения' })).toBeEnabled(),
    )

    const captionField = dialog.getByRole('textbox', { name: 'Добавить подпись' })
    fireEvent.change(captionField, { target: { value: caption } })
    expect(captionField).toHaveValue(caption)
    expect([...(captionField as HTMLInputElement).value].at(-1)).toBe('Ω')
    await checkFullFieldEdits(captionField as HTMLInputElement, caption)
    fireEvent.change(captionField, { target: { value: caption } })

    await user.click(dialog.getByRole('button', { name: 'Отправить вложения' }))
    await waitFor(() => expect(mockWs.received).toHaveLength(1))
    expect(mockWs.received[0]?.payload.body).toBe(caption)
  })
})
