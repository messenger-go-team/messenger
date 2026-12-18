import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
} from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { User } from '@/api/auth'
import { login } from '@/api/auth'
import * as historyApi from '@/api/history'
import { saveForLater } from '@/api/later'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import { ChatListPage } from '@/features/chats/ChatListPage'
import { LaterPage } from '@/features/later/LaterPage'
import { LaterRemindersProvider } from '@/features/later/LaterRemindersProvider'
import { WsProvider } from '@/features/ws/WsProvider'
import { useWs } from '@/features/ws/useWs'
import { MockWebSocketServer } from '@/ws/mock/server'
import { expectScrollChainWithinViewport } from '@/test/scrollChain'
import { expectMainTabs } from '@/test/mainTabs'
import { reportAttachment } from '@/test/attachmentFixtures'
import { server } from '../../../mocks/server'
import { addUser } from '../../../mocks/data/auth'
import { INITIAL_CHAT_ID } from '../../../mocks/data/history'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
}

const BOB_ID = '00000000-0000-4000-8000-000000000002'
const CHARLIE_ID = '00000000-0000-4000-8000-000000000003'
const LATER_CHAT_ID = '10000000-0000-4000-8000-000000000099'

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

function renderChats(
  auth: AuthContextValue,
  initialPath = '/',
  mockWs = new MockWebSocketServer({ senderId: auth.user?.id ?? ALICE.id }),
) {
  return render(
    <AuthContext.Provider value={auth}>
      <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
        <HistoryState />
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/" element={<ChatListPage />} />
            <Route path="/chats/:chatId" element={<ChatListPage />} />
            <Route path="/contacts" element={<h1>Контакты</h1>} />
          </Routes>
        </MemoryRouter>
      </WsProvider>
    </AuthContext.Provider>,
  )
}

function HistoryState() {
  const { snapshot } = useWs()
  return (
    <span data-testid="history-sync-state" hidden>
      {snapshot.history}
    </span>
  )
}

function savedMessage(seq: number, body: string) {
  return {
    id: crypto.randomUUID(),
    chat_id: INITIAL_CHAT_ID,
    seq,
    sender_id: BOB_ID,
    body,
    created_at: '2026-11-25T10:00:00Z',
  }
}

function chatListResponse(lastMessage: ReturnType<typeof savedMessage> | null, unread: number) {
  return HttpResponse.json({
    chats: [
      {
        id: INITIAL_CHAT_ID,
        type: 'personal',
        created_at: '2026-11-07T11:00:00Z',
        members: [ALICE, { id: BOB_ID, username: 'bob_2' }],
        last_message: lastMessage,
        unread_count: unread,
      },
    ],
  })
}

function deliverMessage(mockWs: MockWebSocketServer, message: ReturnType<typeof savedMessage>) {
  const socket = [...mockWs.connections][0]!
  socket.serverMessage(
    JSON.stringify({
      id: crypto.randomUUID(),
      type: 'message.new',
      ts: message.created_at,
      payload: {
        message_id: message.id,
        client_msg_id: crypto.randomUUID(),
        chat_id: message.chat_id,
        seq: message.seq,
        sender_id: message.sender_id,
        body: message.body,
        created_at: message.created_at,
      },
    }),
  )
}

describe('ChatListPage', () => {
  it('places browser-offline status under the Chats heading and removes it on recovery', async () => {
    const auth = await authValue()
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    try {
      renderChats(auth)
      const title = await screen.findByRole('heading', { name: 'Чаты' })
      const header = title.closest('header')!
      expect(within(header).queryByRole('status')).not.toBeInTheDocument()

      act(() => {
        online.mockReturnValue(false)
        window.dispatchEvent(new Event('offline'))
      })
      expect(within(header).getByRole('status')).toHaveTextContent(/^Нет соединения$/)

      act(() => {
        online.mockReturnValue(true)
        window.dispatchEvent(new Event('online'))
      })
      expect(within(header).queryByRole('status')).not.toBeInTheDocument()
    } finally {
      online.mockRestore()
    }
  })

  it('keeps phone search available during socket loss and uses the same notice as browser offline', async () => {
    const auth = await authValue()
    const ws = new MockWebSocketServer({ senderId: ALICE.id })
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    const findUsers = vi.fn(() => HttpResponse.json({ users: [] }))
    server.use(http.get('/users/search', findUsers))
    vi.stubGlobal('innerWidth', 375)
    try {
      renderChats(auth, '/', ws)
      const header = (await screen.findByRole('heading', { name: 'Чаты' })).closest('header')!
      await waitFor(() => expect(ws.connections.size).toBeGreaterThan(0))

      act(() => {
        online.mockReturnValue(false)
        window.dispatchEvent(new Event('offline'))
      })
      const offline = within(header).getByRole('status')
      expect(offline).toHaveTextContent(/^Нет соединения$/)
      expect(offline).toHaveAttribute('data-slot', 'mobile-chat-offline-status')
      expect(screen.queryByRole('searchbox', { name: 'Поиск по логину' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Новый чат' })).not.toBeInTheDocument()

      await act(async () => {
        online.mockReturnValue(true)
        window.dispatchEvent(new Event('online'))
        ws.disconnectAll(1006, 'test online socket recovery')
      })
      const recovering = await within(header).findByRole('status')
      expect(recovering).toHaveTextContent(/^Нет соединения$/)
      expect(recovering.className).toBe(offline.className)
      const search = screen.getByRole('searchbox', { name: 'Поиск по логину' })
      expect(screen.getByRole('button', { name: 'Новый чат' })).toBeEnabled()
      fireEvent.change(search, { target: { value: 'sample_user' } })
      await waitFor(() => expect(findUsers).toHaveBeenCalled())
      await waitFor(() => expect(within(header).queryByRole('status')).not.toBeInTheDocument(), {
        timeout: 5000,
      })
      expect(search).toHaveValue('sample_user')
    } finally {
      vi.unstubAllGlobals()
      online.mockRestore()
    }
  })

  it('updates peer activity without scrolling a thread near the bottom', async () => {
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderChats(await authValue(), `/chats/${INITIAL_CHAT_ID}`, mockWs)
    const heading = await screen.findByRole('heading', { name: 'bob_2' })
    const header = within(heading.closest('header')!)
    await screen.findByText('Да, договорились.', { selector: 'p' })
    await waitFor(() => expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'))
    const socket = [...mockWs.connections][0]!
    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperties(scroller, {
      scrollHeight: { value: 2_000 },
      clientHeight: { value: 400 },
    })
    const readingPosition = 1_560
    scroller.scrollTop = readingPosition
    fireEvent.scroll(scroller)
    const sendFrame = (type: 'presence' | 'typing', payload: object, offset = 0) => {
      act(() =>
        socket.serverMessage(
          JSON.stringify({
            type,
            payload,
            ts: new Date(Date.now() + offset).toISOString(),
            id: crypto.randomUUID(),
          }),
        ),
      )
      expect(scroller.scrollTop).toBe(readingPosition)
    }

    expect(header.getByText('unknown')).toBeInTheDocument()
    sendFrame('presence', { user_id: CHARLIE_ID, status: 'online', last_seen_at: null })
    expect(header.getByText('unknown')).toBeInTheDocument()
    sendFrame('presence', { user_id: BOB_ID, status: 'online', last_seen_at: null })
    expect(header.getByText('online')).toBeInTheDocument()
    const lastSeen = '2026-11-25T10:00:00Z'
    sendFrame('presence', { user_id: BOB_ID, status: 'offline', last_seen_at: lastSeen }, 5)
    expect(header.getByText('offline')).toBeInTheDocument()
    expect(header.getByRole('time')).toHaveAttribute('datetime', lastSeen)

    const typing = { chat_id: INITIAL_CHAT_ID, user_id: BOB_ID, is_typing: true }
    sendFrame('typing', { ...typing, expires_at: new Date(Date.now() + 5_000).toISOString() })
    expect(header.getByText('печатает…')).toBeInTheDocument()
    sendFrame('typing', { ...typing, is_typing: false, expires_at: new Date().toISOString() }, 5)
    expect(header.getByText('offline')).toBeInTheDocument()

    act(() => deliverMessage(mockWs, savedMessage(7, 'Новое сообщение у нижней границы')))
    expect(
      await screen.findByText('Новое сообщение у нижней границы', { selector: 'p' }),
    ).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(scroller.scrollHeight)

    act(() => mockWs.disconnectAll())
    expect(header.getByText('unknown')).toBeInTheDocument()
  })

  it('resets the peer status when the auth session changes with the same account', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    function PeerStatus() {
      const { snapshot } = useWs()
      return (
        <output>
          {snapshot.presence.find((entry) => entry.user_id === BOB_ID)?.status ?? 'unknown'}
        </output>
      )
    }
    const view = (value: AuthContextValue) => (
      <AuthContext.Provider value={value}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <PeerStatus />
        </WsProvider>
      </AuthContext.Provider>
    )
    const { rerender } = render(view(auth))
    await waitFor(() => expect([...mockWs.connections][0]?.readyState).toBe(1))
    const oldSocket = [...mockWs.connections][0]!
    act(() =>
      oldSocket.serverMessage(
        JSON.stringify({
          type: 'presence',
          payload: { user_id: BOB_ID, status: 'online', last_seen_at: null },
          ts: new Date().toISOString(),
          id: crypto.randomUUID(),
        }),
      ),
    )
    expect(screen.getByText('online')).toBeInTheDocument()
    rerender(view({ ...auth, coordinatorEpoch: 1 }))
    expect(screen.getByText('unknown')).toBeInTheDocument()
    await waitFor(() => {
      expect([...mockWs.connections]).not.toContain(oldSocket)
      expect([...mockWs.connections][0]?.readyState).toBe(1)
    })
  })

  it('stops typing on send and when leaving the thread', async () => {
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderChats(await authValue(), `/chats/${INITIAL_CHAT_ID}`, mockWs)
    await screen.findByRole('heading', { name: 'bob_2' })
    const sent = vi.spyOn([...mockWs.connections][0]!, 'send')
    const input = screen.getByRole('textbox', { name: 'Сообщение' })
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      fireEvent.change(input, { target: { value: 'Привет' } })
      fireEvent.submit(input.closest('form')!)
      const sentTypes = sent.mock.calls
        .map(([frame]) => JSON.parse(frame).type)
        .filter((type) => type === 'typing' || type === 'message.send')
      expect(sentTypes).toEqual(['typing', 'typing', 'message.send'])
      expect(mockWs.receivedTyping.map((event) => event.payload.is_typing)).toEqual([true, false])
      now += 2_000
      fireEvent.change(input, { target: { value: 'Ухожу' } })
      fireEvent.click(screen.getByRole('link', { name: 'К списку чатов' }))
      expect(mockWs.receivedTyping.map((event) => event.payload.is_typing)).toEqual([
        true,
        false,
        true,
        false,
      ])
    } finally {
      clock.mockRestore()
    }
  })

  it('reconciles unread after a private read in another tab without waiting for a poll', async () => {
    const auth = await authValue()
    const message = savedMessage(3, 'Остался непрочитанным')
    let unread = 3
    server.use(http.get('/chats', () => chatListResponse(message, unread)))
    renderChats(auth)
    const row = await screen.findByRole('link', { name: /bob_2/i })
    expect(within(row).getByText('3')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'))
    const otherTab = new BroadcastChannel(`messenger:chat-read:${ALICE.id}:0`)
    try {
      unread = 2
      otherTab.postMessage({ type: 'read-committed', tabId: 'other-tab' })
      expect(await within(row).findByText('2')).toBeInTheDocument()
      expect(within(row).queryByText('3')).not.toBeInTheDocument()
    } finally {
      otherTab.close()
    }
  })

  it('preserves unread on open and when completing an unread message in Later', async () => {
    const auth = await authValue()
    const messages = await historyApi.getMessageHistory(INITIAL_CHAT_ID, auth.accessToken!)
    const unreadMessage = messages.messages.at(-1)!
    await saveForLater(auth.accessToken!, {
      chat_id: INITIAL_CHAT_ID,
      message_id: unreadMessage.id,
      due_at: null,
    })
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    const markRead = vi.spyOn(historyApi, 'markChatRead')
    try {
      render(
        <AuthContext.Provider value={auth}>
          <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
            <MemoryRouter>
              <LaterRemindersProvider>
                <Routes>
                  <Route path="/" element={<ChatListPage />} />
                  <Route path="/chats/:chatId" element={<ChatListPage />} />
                  <Route path="/later" element={<LaterPage />} />
                </Routes>
              </LaterRemindersProvider>
            </MemoryRouter>
          </WsProvider>
        </AuthContext.Provider>,
      )
      const user = userEvent.setup()
      await user.click(await screen.findByRole('link', { name: /bob_2/i }))
      expect(
        await within(screen.getByRole('region', { name: 'Чат с bob_2' })).findByText(
          unreadMessage.body,
        ),
      ).toBeInTheDocument()
      expect(
        within(screen.getByRole('link', { name: /bob_2/i })).getByText('1'),
      ).toBeInTheDocument()
      await user.click(screen.getByRole('link', { name: 'Важно' }))
      const laterGroup = await screen.findByRole('button', { name: 'Без срока' })
      if (laterGroup.getAttribute('aria-expanded') === 'false') await user.click(laterGroup)
      await user.click(await screen.findByRole('link', { name: 'Открыть' }))
      const laterThread = await screen.findByRole('region', { name: 'Чат с bob_2' })
      const socket = [...mockWs.connections][0]!
      act(() =>
        socket.serverMessage(
          JSON.stringify({
            type: 'presence',
            payload: { user_id: BOB_ID, status: 'online', last_seen_at: null },
            ts: new Date().toISOString(),
            id: crypto.randomUUID(),
          }),
        ),
      )
      expect(within(laterThread).getByText('online')).toBeInTheDocument()
      act(() =>
        socket.serverMessage(
          JSON.stringify({
            type: 'typing',
            payload: {
              chat_id: INITIAL_CHAT_ID,
              user_id: BOB_ID,
              is_typing: true,
              expires_at: new Date(Date.now() + 5_000).toISOString(),
            },
            ts: new Date().toISOString(),
            id: crypto.randomUUID(),
          }),
        ),
      )
      expect(within(laterThread).getByText('печатает…')).toBeInTheDocument()
      await user.click(await screen.findByRole('button', { name: 'Готово' }))
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Готово' }),
      )
      expect(await screen.findByText('Вы всё разобрали')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Открыть' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('link', { name: 'Чаты' }))
      const row = await screen.findByRole('link', { name: /bob_2/i })
      expect(within(row).getByText('1')).toBeInTheDocument()
      expect(markRead).not.toHaveBeenCalled()
    } finally {
      markRead.mockRestore()
    }
  })

  it('applies a slow reconciliation response when another periodic tick arrives', async () => {
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const first = savedMessage(1, 'Непрочитанное')
    let calls = 0
    let release!: () => void
    let releaseThird!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const thirdGate = new Promise<void>((resolve) => {
      releaseThird = resolve
    })
    server.use(
      http.get('/chats', async () => {
        calls++
        if (calls === 2) await gate
        if (calls === 3) await thirdGate
        return chatListResponse(first, calls === 1 ? 1 : 0)
      }),
    )
    const auth = await authValue()
    const ticks: Array<() => void> = []
    const realInterval = window.setInterval.bind(window)
    const interval = vi.spyOn(window, 'setInterval').mockImplementation((handler, delay) => {
      if (delay === 30_000 && typeof handler === 'function') {
        ticks.push(handler as () => void)
        return 12345 as unknown as ReturnType<typeof setInterval>
      }
      return realInterval(handler, delay) as unknown as ReturnType<typeof setInterval>
    })
    try {
      const view = renderChats(auth)
      const row = await screen.findByRole('link', { name: /bob_2/i })
      expect(within(row).getByText('1')).toBeInTheDocument()
      await waitFor(() =>
        expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'),
      )
      expect(ticks.length).toBeGreaterThan(0)
      act(() => ticks.forEach((tick) => tick()))
      await waitFor(() => expect(calls).toBe(2))
      act(() => ticks.forEach((tick) => tick()))
      await act(async () => release())
      await waitFor(() => expect(within(row).queryByText('1')).not.toBeInTheDocument())
      view.unmount()
    } finally {
      release()
      releaseThird()
      interval.mockRestore()
      visibility.mockRestore()
    }
  })
  it('refreshes unread on the periodic reconciliation while the tab remains visible', async () => {
    const first = savedMessage(1, 'Непрочитанное')
    let unread = 1
    server.use(http.get('/chats', () => chatListResponse(first, unread)))
    const auth = await authValue()
    let tick: (() => void) | undefined
    const interval = vi.spyOn(window, 'setInterval').mockImplementation((handler, delay) => {
      if (delay === 30_000 && typeof handler === 'function') tick = handler as () => void
      return 12345 as unknown as ReturnType<typeof setInterval>
    })
    try {
      const view = renderChats(auth)
      const row = await screen.findByRole('link', { name: /bob_2/i })
      expect(within(row).getByText('1')).toBeInTheDocument()
      expect(tick).toBeDefined()
      unread = 0
      act(() => tick!())
      await waitFor(() => expect(within(row).queryByText('1')).not.toBeInTheDocument())
      view.unmount()
    } finally {
      interval.mockRestore()
    }
  })
  it('loads chats sorted by last message and hides zero unread badges', async () => {
    server.use(
      http.get('/chats', () =>
        HttpResponse.json({
          chats: [
            {
              id: LATER_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-07T11:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: CHARLIE_ID, username: 'charlie_3' },
              ],
              last_message: {
                id: 'm-new',
                chat_id: LATER_CHAT_ID,
                seq: 1,
                sender_id: CHARLIE_ID,
                body: 'новое',
                created_at: '2026-11-19T12:00:00Z',
              },
              unread_count: 0,
            },
            {
              id: INITIAL_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-07T11:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: BOB_ID, username: 'bob_2' },
              ],
              last_message: {
                id: 'm-old',
                chat_id: INITIAL_CHAT_ID,
                seq: 1,
                sender_id: BOB_ID,
                body: 'старое',
                created_at: '2026-11-19T10:00:00Z',
              },
              unread_count: 2,
            },
          ],
        }),
      ),
    )
    const auth = await authValue()
    renderChats(auth)

    expect(await screen.findByRole('heading', { name: 'Чаты' })).toBeInTheDocument()
    const rows = await screen.findAllByRole('link', { name: /charlie_3|bob_2/i })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAccessibleName(/charlie_3/i)
    expect(rows[1]).toHaveAccessibleName(/bob_2/i)
    expect(within(rows[0]).queryByText(/^\d+$/)).not.toBeInTheDocument()
    expect(within(rows[1]).getByText('2')).toBeInTheDocument()
  })

  it.each([true, false])(
    'applies the server list after reconnect (missed message: %s)',
    async (missed) => {
      const first = savedMessage(1, 'До разрыва')
      const second = { ...savedMessage(2, ''), attachments: [reportAttachment] }
      let reconnecting = false
      let listCalls = 0
      const afterSequences: Array<string | null> = []
      let releaseRecovery!: () => void
      const recoveryGate = new Promise<void>((resolve) => {
        releaseRecovery = resolve
      })
      server.use(
        http.get('/chats', () => {
          listCalls += 1
          return chatListResponse(
            reconnecting && missed ? second : first,
            reconnecting && !missed ? 0 : 1,
          )
        }),
        http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
          afterSequences.push(new URL(request.url).searchParams.get('after_seq'))
          if (reconnecting) await recoveryGate
          const message = reconnecting ? (missed ? second : null) : first
          return HttpResponse.json({
            messages: message ? [message] : [],
            next_after_seq: message?.seq ?? null,
            has_more_after: false,
          })
        }),
      )
      const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
      renderChats(await authValue(), '/', mockWs)
      const row = await screen.findByRole('link', { name: /bob_2/i })
      expect(within(row).getByText('1')).toBeInTheDocument()
      await waitFor(() =>
        expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'),
      )
      expect(listCalls).toBe(1)
      expect(afterSequences).toEqual(['0'])

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await act(async () => {
          reconnecting = true
          mockWs.disconnectAll()
          await vi.advanceTimersByTimeAsync(2_000)
        })
      } finally {
        vi.useRealTimers()
      }
      await waitFor(() => expect(afterSequences).toEqual(['0', '1']))
      expect(within(row).getByText('До разрыва')).toBeInTheDocument()
      expect(within(row).getByText('1')).toBeInTheDocument()
      await act(async () => releaseRecovery())
      await waitFor(() => {
        expect(within(row).getByText(missed ? 'Файл · отчёт.pdf' : first.body)).toBeInTheDocument()
        expect(Boolean(within(row).queryByText('1'))).toBe(missed)
      })
      expect(listCalls).toBe(2)
    },
  )

  it('refreshes after an empty reconnect even with an older list request for the same token', async () => {
    const first = savedMessage(1, 'До разрыва')
    let unread = 1
    const listTokens: Array<string | null> = []
    const afterSequences: Array<string | null> = []
    let releaseOldList!: () => void
    const oldListGate = new Promise<void>((resolve) => {
      releaseOldList = resolve
    })
    server.use(
      http.get('/chats', async ({ request }) => {
        const unreadAtRequest = unread
        listTokens.push(request.headers.get('authorization'))
        if (listTokens.length === 2) await oldListGate
        return chatListResponse(first, unreadAtRequest)
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const after = new URL(request.url).searchParams.get('after_seq')
        afterSequences.push(after)
        return HttpResponse.json({
          messages: after === '0' ? [first] : [],
          next_after_seq: after === '0' ? first.seq : null,
          has_more_after: false,
        })
      }),
    )
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    const auth = await authValue()
    renderChats(auth, '/', mockWs)
    const row = await screen.findByRole('link', { name: /bob_2/i })
    expect(within(row).getByText('1')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'))
    expect(listTokens).toHaveLength(1)

    try {
      act(() =>
        deliverMessage(mockWs, { ...savedMessage(1, 'Другой чат'), chat_id: LATER_CHAT_ID }),
      )
      await waitFor(() => expect(listTokens).toHaveLength(2))

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await act(async () => {
          mockWs.disconnectAll()
          unread = 0 // History reflects a read from a different tab while this socket is offline.
          await vi.advanceTimersByTimeAsync(2_000)
        })
      } finally {
        vi.useRealTimers()
      }

      expect(screen.getByTestId('history-sync-state')).toHaveTextContent('syncing')
      expect(listTokens).toHaveLength(2)
      expect(afterSequences).toEqual(['0'])

      await act(async () => releaseOldList())
      await waitFor(() => expect(afterSequences).toEqual(['0', '1']))
      await waitFor(() => expect(within(row).queryByText('1')).not.toBeInTheDocument())
      expect(within(row).getByText(first.body)).toBeInTheDocument()
      expect(listTokens).toEqual(Array(3).fill(`Bearer ${auth.accessToken}`))
    } finally {
      releaseOldList()
    }
  })

  it('shows successful list responses while coalescing a continuing burst of live messages', async () => {
    const messages = Array.from({ length: 7 }, (_, index) =>
      savedMessage(index + 1, `Сообщение ${index + 1}`),
    )
    const gates: Array<() => void> = []
    let calls = 0
    server.use(
      http.get('/chats', async () => {
        const index = calls++
        await new Promise<void>((resolve) => {
          gates[index] = resolve
        })
        return chatListResponse(messages[index]!, index + 1)
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({ messages: [], next_after_seq: null, has_more_after: false }),
      ),
    )
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    renderChats(await authValue(), '/', mockWs)
    await waitFor(() => expect(gates[0]).toBeDefined())
    await waitFor(() =>
      expect(screen.getByTestId('history-sync-state')).toHaveTextContent('syncing'),
    )
    act(() => {
      for (const message of messages.slice(0, 3)) deliverMessage(mockWs, message)
    })
    expect(calls).toBe(1)
    await act(async () => gates[0]!())
    const row = await screen.findByRole('link', { name: /bob_2/i })
    expect(within(row).getByText('Сообщение 1')).toBeInTheDocument()
    await waitFor(() => expect(gates[1]).toBeDefined())
    for (const message of messages.slice(3, 6)) {
      act(() => deliverMessage(mockWs, message))
    }
    expect(calls).toBe(2)
    await act(async () => gates[1]!())
    expect(await within(row).findByText('Сообщение 2')).toBeInTheDocument()
    await waitFor(() => expect(gates[2]).toBeDefined())
    await act(async () => gates[2]!())
    expect(await within(row).findByText('Сообщение 3')).toBeInTheDocument()
    expect(calls).toBe(3)
  })

  it('discards the pending list response after a partial mark-read', async () => {
    const message = savedMessage(1, 'Показано')
    const laterMessage = savedMessage(2, 'Ещё не показано')
    const stale = { ...laterMessage, body: 'Устаревший ответ' }
    let releaseRead!: () => void
    let releaseOldList!: () => void
    let releaseNewList!: () => void
    let calls = 0
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const oldListGate = new Promise<void>((resolve) => {
      releaseOldList = resolve
    })
    const newListGate = new Promise<void>((resolve) => {
      releaseNewList = resolve
    })
    server.use(
      http.get('/chats', async () => {
        calls += 1
        if (calls === 2) {
          await oldListGate
          return chatListResponse(stale, 2)
        }
        if (calls === 3) {
          await newListGate
          return chatListResponse(laterMessage, 1)
        }
        return chatListResponse(laterMessage, 2)
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) =>
        HttpResponse.json({
          messages: [message, laterMessage],
          next_before_seq: null,
          has_more: false,
          next_after_seq: new URL(request.url).searchParams.has('after_seq')
            ? laterMessage.seq
            : null,
          has_more_after: false,
        }),
      ),
      http.post(`/chats/${INITIAL_CHAT_ID}/read`, async () => {
        await readGate
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const markRead = vi.spyOn(historyApi, 'markChatRead')
    const otherTab = new BroadcastChannel(`messenger:chat-read:${ALICE.id}:0`)
    const onRead = vi.fn()
    otherTab.onmessage = ({ data }) => onRead(data)
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: IntersectionObserverCallback

        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback
        }
        observe(target: Element) {
          if ((target as HTMLElement).dataset.seq !== '1') return
          queueMicrotask(() =>
            this.callback(
              [
                {
                  target,
                  isIntersecting: true,
                  intersectionRatio: 1,
                  intersectionRect: new DOMRect(0, 0, 100, 100),
                } as IntersectionObserverEntry,
              ],
              this as unknown as IntersectionObserver,
            ),
          )
        }
        unobserve() {}
        disconnect() {}
      },
    )
    try {
      const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
      renderChats(await authValue(), `/chats/${INITIAL_CHAT_ID}`, mockWs)
      const row = await screen.findByRole('link', { name: /bob_2/i })
      await waitFor(() =>
        expect(markRead).toHaveBeenCalledWith(INITIAL_CHAT_ID, 1, expect.any(String)),
      )
      expect(within(row).getByText('2')).toBeInTheDocument()
      await waitFor(() =>
        expect(screen.getByTestId('history-sync-state')).toHaveTextContent('ready'),
      )
      act(() =>
        deliverMessage(mockWs, { ...savedMessage(1, 'Другой чат'), chat_id: LATER_CHAT_ID }),
      )
      await waitFor(() => expect(calls).toBe(2))
      await act(async () => {
        releaseRead()
        await markRead.mock.results[0]?.value
      })
      expect(calls).toBe(2)
      await waitFor(() =>
        expect(onRead).toHaveBeenCalledWith(expect.objectContaining({ type: 'read-committed' })),
      )
      await act(async () => releaseOldList())
      await waitFor(() => expect(calls).toBe(3))
      expect(within(row).queryByText(stale.body)).not.toBeInTheDocument()
      await act(async () => releaseNewList())
      expect(await within(row).findByText('1')).toBeInTheDocument()
      expect(within(row).queryByText('2')).not.toBeInTheDocument()
    } finally {
      releaseRead()
      releaseOldList()
      releaseNewList()
      otherTab.close()
      markRead.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('shows empty state when there are no chats', async () => {
    server.use(http.get('/chats', () => HttpResponse.json({ chats: [] })))
    const auth = await authValue()
    renderChats(auth)

    expect(await screen.findByText('У вас нет чатов')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Найти человека' }).length).toBeGreaterThan(0)
  })

  it('shows not-selected panel on the right when no chat is open', async () => {
    const auth = await authValue()
    renderChats(auth)
    expect(await screen.findByRole('heading', { name: 'Выберите чат' })).toBeInTheDocument()
  })

  it('shows loading then list', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/chats', async () => {
        await gate
        return HttpResponse.json({
          chats: [
            {
              id: INITIAL_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-07T11:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: BOB_ID, username: 'bob_2' },
              ],
              last_message: {
                id: 'm1',
                chat_id: INITIAL_CHAT_ID,
                seq: 1,
                sender_id: BOB_ID,
                body: 'привет',
                created_at: '2026-11-19T10:48:00Z',
              },
              unread_count: 0,
            },
          ],
        })
      }),
    )
    const auth = await authValue()
    renderChats(auth)

    expect(await screen.findByRole('status', { name: 'Загрузка чатов' })).toBeInTheDocument()
    release()
    expect(await screen.findByText('bob_2')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Загрузка чатов' })).not.toBeInTheDocument()
  })

  it('keeps the chat list hidden below desktop and preserves the desktop search width', async () => {
    const auth = await authValue()
    renderChats(auth, `/chats/${INITIAL_CHAT_ID}`)

    expect(await screen.findByRole('link', { name: 'К списку чатов' })).toBeInTheDocument()
    const chatsHeading = screen.getByRole('heading', { name: 'Чаты' })
    const listPane = chatsHeading.closest('aside')
    expect(listPane).toHaveClass('hidden', 'lg:flex', 'lg:max-w-[344px]')
    expect(within(listPane!).getByRole('searchbox').parentElement).toHaveClass('lg:w-[312px]')
  })

  it('shows all main tabs with Чаты current on the list and in a thread', async () => {
    const auth = await authValue()
    const view = renderChats(auth)
    await screen.findByRole('heading', { name: 'Чаты' })
    expectMainTabs('Чаты')
    view.unmount()

    renderChats(auth, `/chats/${INITIAL_CHAT_ID}`)
    await screen.findByTestId('chat-thread-scroll')
    expectMainTabs('Чаты')
  })

  it('keeps the chat list scrollable inside the viewport on mobile (min-h-0 chain)', async () => {
    const auth = await authValue()
    renderChats(auth)

    const listPane = (await screen.findByRole('heading', { name: 'Чаты' })).closest('aside')!
    expectScrollChainWithinViewport(listPane.querySelector('.overflow-y-auto')!)
  })

  it('keeps the thread composer inside the viewport on mobile (min-h-0 chain)', async () => {
    const auth = await authValue()
    renderChats(auth, `/chats/${INITIAL_CHAT_ID}`)

    const scroller = await screen.findByTestId('chat-thread-scroll')
    expectScrollChainWithinViewport(scroller)
    // sr-only статусы absolute: без relative они растягивают документ, и страница уезжает.
    expect(scroller).toHaveClass('relative')
  })

  it('shows error with retry when list fails', async () => {
    server.use(
      http.get('/chats', () =>
        HttpResponse.json({ code: 'unknown_error', message: 'unavailable' }, { status: 503 }),
      ),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/не удалось загрузить/i)
    expect(within(alert).getByText('Проверьте соединение и попробуйте снова')).toHaveClass(
      'lg:hidden',
    )
    expect(within(alert).getByText('Не удалось загрузить чаты. Повторите попытку.')).toHaveClass(
      'max-lg:hidden',
    )
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText('bob_2')).toBeInTheDocument()
  })

  it('clears previous search results as soon as the prefix changes', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByRole('heading', { name: 'Чаты' })
    const search = screen.getByRole('searchbox', { name: 'Поиск по логину' })
    await user.type(search, 'bob')
    expect(await screen.findByRole('button', { name: /Написать bob_2/i })).toBeInTheDocument()

    await user.clear(search)
    await user.type(search, 'char')
    expect(screen.queryByRole('button', { name: /Написать bob_2/i })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /Написать charlie_3/i })).toBeInTheDocument()
  })

  it('opens a chat from POST even when refreshing the list fails', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    // После create список падает; до create оба клиента получают [].
    let failListAfterCreate = false
    let createdChat = false
    server.use(
      http.get('/chats', () => {
        if (failListAfterCreate) {
          return HttpResponse.json(
            { code: 'unknown_error', message: 'unavailable' },
            { status: 503 },
          )
        }
        if (!createdChat) {
          return HttpResponse.json({ chats: [] })
        }
        return HttpResponse.json({
          chats: [
            {
              id: LATER_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-19T12:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: CHARLIE_ID, username: 'charlie_3' },
              ],
              last_message: null,
              unread_count: 0,
            },
          ],
        })
      }),
      http.post('/chats/personal', async ({ request }) => {
        failListAfterCreate = true
        createdChat = true
        const body = (await request.json()) as { user_id: string }
        return HttpResponse.json(
          {
            id: LATER_CHAT_ID,
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: body.user_id, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByText('У вас нет чатов')
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'char')
    await user.click(await screen.findByRole('button', { name: /Написать charlie_3/i }))

    expect(await screen.findByRole('heading', { name: 'charlie_3' })).toBeInTheDocument()

    await user.clear(screen.getByRole('searchbox', { name: 'Поиск по логину' }))
    const listAlert = await screen.findByText(/Не удалось загрузить чаты/i)
    const retry = within(listAlert.closest('[role="alert"]') as HTMLElement).getByRole('button', {
      name: 'Повторить',
    })
    expect(screen.getByText('У вас нет чатов')).toBeInTheDocument()

    failListAfterCreate = false
    await user.click(retry)
    expect(await screen.findByRole('link', { name: /charlie_3/i })).toBeInTheDocument()
    expect(screen.queryByText(/Не удалось загрузить чаты/i)).not.toBeInTheDocument()
  })

  it('keeps preview and unread when refresh after opening an existing chat fails', async () => {
    let failListAfterCreate = false
    const existingList = {
      chats: [
        {
          id: INITIAL_CHAT_ID,
          type: 'personal' as const,
          created_at: '2026-11-07T11:00:00Z',
          members: [
            { id: ALICE.id, username: 'alice_1' },
            { id: BOB_ID, username: 'bob_2' },
          ],
          last_message: {
            id: 'm-old',
            chat_id: INITIAL_CHAT_ID,
            seq: 1,
            sender_id: BOB_ID,
            body: 'старое превью',
            created_at: '2026-11-19T10:00:00Z',
          },
          unread_count: 3,
        },
      ],
    }
    server.use(
      http.get('/chats', () => {
        if (failListAfterCreate) {
          return HttpResponse.json(
            { code: 'unknown_error', message: 'unavailable' },
            { status: 503 },
          )
        }
        return HttpResponse.json(existingList)
      }),
      http.post('/chats/personal', async () => {
        failListAfterCreate = true
        return HttpResponse.json({
          id: INITIAL_CHAT_ID,
          type: 'personal',
          created_at: '2026-11-07T11:00:00Z',
          members: [
            { id: ALICE.id, username: 'alice_1' },
            { id: BOB_ID, username: 'bob_2' },
          ],
          last_seq: 1,
        })
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    const bobRow = await screen.findByRole('link', { name: /bob_2/i })
    expect(within(bobRow).getByText('3')).toBeInTheDocument()
    expect(within(bobRow).getByText('старое превью')).toBeInTheDocument()

    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'bob')
    await user.click(await screen.findByRole('button', { name: /Написать bob_2/i }))

    expect(await screen.findByRole('heading', { name: 'bob_2' })).toBeInTheDocument()
    await user.clear(screen.getByRole('searchbox', { name: 'Поиск по логину' }))

    const rowAfter = await screen.findByRole('link', { name: /bob_2/i })
    expect(within(rowAfter).getByText('3')).toBeInTheDocument()
    expect(within(rowAfter).getByText('старое превью')).toBeInTheDocument()
    const listAlertText = await screen.findByText(/Не удалось загрузить чаты/i)
    expect(
      within(listAlertText.closest('[role="alert"]') as HTMLElement).getByRole('button', {
        name: 'Повторить',
      }),
    ).toBeInTheDocument()
  })

  it('queues a fresh list after chat creation and ignores the pre-mutation response', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let releaseInitial!: () => void
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve
    })
    let listCalls = 0
    server.use(
      http.get('/chats', async () => {
        listCalls += 1
        if (listCalls === 1) {
          await initialGate
          return HttpResponse.json({ chats: [] })
        }
        return HttpResponse.json({
          chats: [
            {
              id: LATER_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-19T12:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: CHARLIE_ID, username: 'charlie_3' },
              ],
              last_message: null,
              unread_count: 0,
            },
          ],
        })
      }),
      http.post('/chats/personal', async ({ request }) => {
        const body = (await request.json()) as { user_id: string }
        return HttpResponse.json(
          {
            id: LATER_CHAT_ID,
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: body.user_id, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    expect(await screen.findByRole('status', { name: 'Загрузка чатов' })).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'char')
    await user.click(await screen.findByRole('button', { name: /Написать charlie_3/i }))
    expect(await screen.findByRole('heading', { name: 'charlie_3' })).toBeInTheDocument()

    await user.clear(screen.getByRole('searchbox', { name: 'Поиск по логину' }))
    expect(listCalls).toBe(1)

    await act(async () => {
      releaseInitial()
    })

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /charlie_3/i })).toBeInTheDocument()
    })
    expect(screen.queryByText('Начните переписку')).not.toBeInTheDocument()
  })

  it('shows not-found search empty state', async () => {
    server.use(http.get('/users/search', () => HttpResponse.json({ users: [] })))
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByRole('heading', { name: 'Чаты' })
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'zzz')
    expect(await screen.findByText('Никого не нашли')).toBeInTheDocument()
    expect(screen.getByText(/Проверьте логин/i)).toBeInTheDocument()
  })

  it('does not navigate when the user goes back before POST resolves', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    server.use(
      http.get('/chats', () =>
        HttpResponse.json({
          chats: [
            {
              id: INITIAL_CHAT_ID,
              type: 'personal',
              created_at: '2026-11-07T11:00:00Z',
              members: [
                { id: ALICE.id, username: 'alice_1' },
                { id: BOB_ID, username: 'bob_2' },
              ],
              last_message: {
                id: 'm1',
                chat_id: INITIAL_CHAT_ID,
                seq: 1,
                sender_id: BOB_ID,
                body: 'привет',
                created_at: '2026-11-19T10:48:00Z',
              },
              unread_count: 0,
            },
          ],
        }),
      ),
      http.post('/chats/personal', async ({ request }) => {
        await createGate
        const body = (await request.json()) as { user_id: string }
        return HttpResponse.json(
          {
            id: LATER_CHAT_ID,
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: body.user_id, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: auth.user?.id ?? ALICE.id })
    const router = createMemoryRouter(
      [
        { path: '/', element: <ChatListPage /> },
        { path: '/chats/:chatId', element: <ChatListPage /> },
      ],
      { initialEntries: ['/', `/chats/${INITIAL_CHAT_ID}`], initialIndex: 1 },
    )
    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <RouterProvider router={router} />
        </WsProvider>
      </AuthContext.Provider>,
    )

    expect(await screen.findByRole('heading', { name: 'bob_2' })).toBeInTheDocument()
    const user = userEvent.setup()
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'char')
    await user.click(await screen.findByRole('button', { name: /Написать charlie_3/i }))

    await act(async () => {
      await router.navigate(-1)
    })
    expect(await screen.findByText(/Выберите чат/i)).toBeInTheDocument()

    await act(async () => {
      releaseCreate()
    })

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'charlie_3' })).not.toBeInTheDocument()
    })
    expect(screen.getByText(/Выберите чат/i)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/')
  })

  it('retries opening the selected user after a failed create', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let createCalls = 0
    server.use(
      http.post('/chats/personal', async ({ request }) => {
        createCalls += 1
        if (createCalls === 1) {
          return HttpResponse.json(
            { code: 'unknown_error', message: 'unavailable' },
            { status: 503 },
          )
        }
        const body = (await request.json()) as { user_id: string }
        return HttpResponse.json(
          {
            id: LATER_CHAT_ID,
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: body.user_id, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByRole('heading', { name: 'Чаты' })
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'char')
    await user.click(await screen.findByRole('button', { name: /Написать charlie_3/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/не удалось открыть чат/i)

    await user.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByRole('heading', { name: 'charlie_3' })).toBeInTheDocument()
    expect(createCalls).toBe(2)
  })

  it('shows a hint for invalid search input instead of calling the API', async () => {
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByRole('heading', { name: 'Чаты' })
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'алиса')
    expect(await screen.findByText(/латинские буквы/i)).toBeInTheDocument()
  })

  it('disables every write button while one chat is opening', async () => {
    addUser({
      id: CHARLIE_ID,
      username: 'charlie_3',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    addUser({
      id: '00000000-0000-4000-8000-000000000004',
      username: 'dana_4',
      password: 'test-password',
      created_at: '2026-11-01T10:10:00Z',
    })
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    server.use(
      http.get('/users/search', () =>
        HttpResponse.json({
          users: [
            { id: CHARLIE_ID, username: 'charlie_3' },
            { id: '00000000-0000-4000-8000-000000000004', username: 'dana_4' },
          ],
        }),
      ),
      http.post('/chats/personal', async ({ request }) => {
        await createGate
        const body = (await request.json()) as { user_id: string }
        return HttpResponse.json(
          {
            id: LATER_CHAT_ID,
            type: 'personal',
            created_at: '2026-11-19T12:00:00Z',
            members: [
              { id: ALICE.id, username: 'alice_1' },
              { id: body.user_id, username: 'charlie_3' },
            ],
            last_seq: 0,
          },
          { status: 201 },
        )
      }),
    )
    const auth = await authValue()
    const user = userEvent.setup()
    renderChats(auth)

    await screen.findByRole('heading', { name: 'Чаты' })
    await user.type(screen.getByRole('searchbox', { name: 'Поиск по логину' }), 'a')
    const writeCharlie = await screen.findByRole('button', { name: /Написать charlie_3/i })
    const writeDana = screen.getByRole('button', { name: /Написать dana_4/i })
    await user.click(writeCharlie)
    expect(writeCharlie).toBeDisabled()
    expect(writeDana).toBeDisabled()
    releaseCreate()
    expect(await screen.findByRole('heading', { name: 'charlie_3' })).toBeInTheDocument()
  })
  it('opens the chat at focusMessageId from navigation state and consumes it once', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    const targetId = '20000000-0000-4000-8000-000000000003'
    const target = { ...savedMessage(3, 'Как дела?'), id: targetId }
    // The target exercises the context response, independently of background History catch-up.
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${targetId}/context`, () =>
        HttpResponse.json({
          target_message_id: targetId,
          messages: [target],
          next_before_seq: target.seq,
          next_after_seq: target.seq,
          has_more_before: true,
          has_more_after: true,
        }),
      ),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [],
          next_before_seq: null,
          next_after_seq: null,
          has_more_before: false,
          has_more_after: false,
        }),
      ),
    )

    function LocationState() {
      const location = useLocation()
      return <output data-testid="nav-state">{JSON.stringify(location.state)}</output>
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter
            initialEntries={[
              {
                pathname: `/chats/${INITIAL_CHAT_ID}`,
                state: { peerUsername: 'bob_2', focusMessageId: targetId },
              },
            ]}
          >
            <LocationState />
            <Routes>
              <Route path="/chats/:chatId" element={<ChatListPage />} />
            </Routes>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    expect(await screen.findByText('Как дела?')).toBeInTheDocument()
    await waitFor(() => {
      expect(document.querySelector(`[data-message-id="${targetId}"]`)).toHaveAttribute(
        'data-highlighted',
        'true',
      )
    })
    // One-shot: focusMessageId is dropped, peerUsername is kept for the header.
    await waitFor(() =>
      expect(screen.getByTestId('nav-state')).toHaveTextContent('{"peerUsername":"bob_2"}'),
    )
  })
})
