import { useEffect, useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '@/api/auth'
import { login } from '@/api/auth'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context'
import {
  isChatAccessBlocked,
  recordChatAccessDenial,
  resetChatAccessBlocks,
} from '@/features/chats/chatAccessBlock'
import { ChatThread } from '@/features/chats/ChatThread'
import { LaterRemindersProvider } from '@/features/later/LaterRemindersProvider'
import { useLaterReminders } from '@/features/later/useLaterReminders'
import { WsProvider } from '@/features/ws/WsProvider'
import { useWs } from '@/features/ws/useWs'
import type { MessengerWebSocketClient } from '@/ws'
import { MockWebSocketServer } from '@/ws/mock/server'
import { server } from '../../../mocks/server'
import {
  INITIAL_CHAT_ID,
  addMockHistoryMessage,
  getHistoryMessageContext,
  getHistoryMessagePage,
} from '../../../mocks/data/history'
import { seedLaterMocks } from '../../../mocks/handlers/later'

const ALICE: User = {
  id: '00000000-0000-4000-8000-000000000001',
  username: 'alice_1',
  created_at: '2026-01-01T00:00:00Z',
}
const BOB_ID = '00000000-0000-4000-8000-000000000002'
const TOTAL = 120

function messageId(seq: number) {
  return `20000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
}

function bodyOf(seq: number) {
  return `Сообщение №${seq}`
}

function seedHistoryRange(from: number, to: number) {
  for (let seq = from; seq <= to; seq += 1) {
    addMockHistoryMessage({
      id: messageId(seq),
      chat_id: INITIAL_CHAT_ID,
      seq,
      sender_id: seq % 2 === 0 ? BOB_ID : ALICE.id,
      body: bodyOf(seq),
      created_at: '2026-11-02T10:00:00Z',
    })
  }
}

/** Расширяет фикстуру из 6 сообщений до TOTAL, чтобы окно контекста не покрывало весь чат. */
function seedLongHistory() {
  seedHistoryRange(7, TOTAL)
}

/**
 * Первичная синхронизация видит чат только до savedCursor (курсор S); after_seq-страницы
 * recovery отдаёт `catchUp`, пока он не вернул null. before_seq — обычная лента.
 */
function savedCursorHistoryHandler(
  savedCursor: number,
  catchUp: (afterSeq: number, limit: number) => Promise<Response | null>,
) {
  return http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
    const url = new URL(request.url)
    const afterRaw = url.searchParams.get('after_seq')
    const beforeRaw = url.searchParams.get('before_seq')
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw === null ? 50 : Number(limitRaw)
    if (afterRaw !== null) {
      const after = Number(afterRaw)
      const recovery = await catchUp(after, limit)
      if (recovery) return recovery
      if (after >= savedCursor) {
        return HttpResponse.json({
          messages: [],
          next_before_seq: null,
          next_after_seq: null,
          has_more_before: false,
          has_more_after: false,
        })
      }
      const page = getHistoryMessagePage(INITIAL_CHAT_ID, {
        afterSeq: after,
        limit: Math.min(limit, savedCursor - after),
      })
      const messages = page.messages.filter((message) => message.seq <= savedCursor)
      return HttpResponse.json({
        messages,
        next_before_seq: messages[0]?.seq ?? null,
        next_after_seq: savedCursor,
        has_more_before: Boolean(messages[0]),
        has_more_after: false,
      })
    }
    return HttpResponse.json(
      getHistoryMessagePage(INITIAL_CHAT_ID, {
        beforeSeq: beforeRaw === null ? undefined : Number(beforeRaw),
        limit,
      }),
    )
  })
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

function LaterCount() {
  const { entries } = useLaterReminders()
  return <p data-testid="later-count">{entries.length}</p>
}

let probedWsClient: MessengerWebSocketClient | null = null

function HistoryCursorProbe() {
  const { client, snapshot } = useWs()
  useEffect(() => {
    probedWsClient = client
  }, [client])
  return (
    <span data-testid="history-sync-cursor" hidden>
      {`${snapshot.history}:${client?.getSyncedCursor(INITIAL_CHAT_ID) ?? 0}:${snapshot.transport}:${snapshot.recoveryVersion}`}
    </span>
  )
}

/** Сообщения чата в WS-хранилище клиента с seq >= from: ровно from..to, по одному на seq/id. */
function expectStoredSeqRange(from: number, to: number) {
  const chatId = INITIAL_CHAT_ID.toLowerCase()
  const stored = (probedWsClient?.getSnapshot().messages ?? []).filter(
    (message) => message.chat_id === chatId && message.seq >= from,
  )
  expect(stored.map(({ seq, id, body }) => ({ seq, id, body }))).toEqual(
    Array.from({ length: to - from + 1 }, (_, index) => ({
      seq: from + index,
      id: messageId(from + index),
      body: bodyOf(from + index),
    })),
  )
}

function threadTree(
  auth: AuthContextValue,
  props: { chatId?: string; focusMessageId?: string | null; onFocusConsumed?: () => void },
  mockWs: MockWebSocketServer,
) {
  const { chatId = INITIAL_CHAT_ID, ...threadProps } = props
  return (
    <AuthContext.Provider value={auth}>
      <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
        <MemoryRouter>
          <LaterRemindersProvider>
            <LaterCount />
            <HistoryCursorProbe />
            <ChatThread chatId={chatId} peerUsername="bob_2" {...threadProps} />
          </LaterRemindersProvider>
        </MemoryRouter>
      </WsProvider>
    </AuthContext.Provider>
  )
}

function renderThread(
  auth: AuthContextValue,
  props: { chatId?: string; focusMessageId?: string | null; onFocusConsumed?: () => void },
  mockWs = new MockWebSocketServer({ senderId: ALICE.id }),
) {
  mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)
  return render(threadTree(auth, props, mockWs))
}

const BOB: User = {
  id: BOB_ID,
  username: 'bob_2',
  created_at: '2026-01-01T00:00:00Z',
}

async function bobAuthValue(): Promise<AuthContextValue> {
  const session = await login({ username: 'bob_2', password: 'correct-horse-battery' })
  return { ...(await authValue()), user: BOB, accessToken: session.access_token }
}

/** Harness с кнопкой «jump»: переключает focusMessageId на `next` в уже открытом чате. */
function renderJumpHarness(
  auth: AuthContextValue,
  initial: string | null,
  next: string | null,
  senderId: string = ALICE.id,
) {
  const mockWs = new MockWebSocketServer({ senderId })
  mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

  function Harness() {
    const [focus, setFocus] = useState<string | null>(initial)
    return (
      <>
        <button type="button" onClick={() => setFocus(next)}>
          jump
        </button>
        <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" focusMessageId={focus} />
      </>
    )
  }

  return render(
    <AuthContext.Provider value={auth}>
      <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
        <MemoryRouter>
          <LaterRemindersProvider>
            <Harness />
          </LaterRemindersProvider>
        </MemoryRouter>
      </WsProvider>
    </AuthContext.Provider>,
  )
}

function bubble(seq: number) {
  return document.querySelector(
    `[data-testid="chat-thread-scroll"] [data-message-id="${messageId(seq)}"]`,
  )
}

describe('ChatThread jump to message', () => {
  const scrollIntoView = vi.fn()

  beforeEach(() => {
    scrollIntoView.mockReset()
    Element.prototype.scrollIntoView = scrollIntoView
    seedLongHistory()
  })

  afterEach(() => {
    server.events.removeAllListeners()
    probedWsClient = null
    resetChatAccessBlocks()
    vi.unstubAllGlobals()
    // @ts-expect-error jsdom не определяет scrollIntoView — возвращаем исходное состояние.
    delete Element.prototype.scrollIntoView
  })

  it('loads the context window, scrolls to the target and highlights it', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(20) })

    expect(await screen.findByText(bodyOf(20))).toBeInTheDocument()
    // limit 50 → 24 older + target + 25 newer: seq 1..45; the latest page is not loaded.
    expect(screen.getByText(bodyOf(45))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()

    await waitFor(() => expect(bubble(20)).toHaveAttribute('data-highlighted', 'true'))
    expect(screen.getByText(bodyOf(20)).parentElement).toHaveClass('ring-primary')
    expect(bubble(21)).not.toHaveAttribute('data-highlighted')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
    expect(scrollIntoView.mock.contexts[0]).toBe(bubble(20))
  })

  it.each([
    { senderId: BOB_ID, selectedBackground: 'bg-[#E2E8F0]' },
    { senderId: ALICE.id, selectedBackground: 'bg-[#B2E8EC]' },
  ])(
    'highlights a matching photo caption without a ring ($senderId)',
    async ({ senderId, selectedBackground }) => {
      const targetSeq = TOTAL + 1
      const caption = {
        id: messageId(targetSeq),
        chat_id: INITIAL_CHAT_ID,
        seq: targetSeq,
        sender_id: senderId,
        body: 'Фото с подписью',
        created_at: '2026-11-02T10:00:00Z',
        attachments: [
          {
            id: '30000000-0000-4000-8000-000000000001',
            file_name: 'photo.jpg',
            media_type: 'image/jpeg' as const,
            size_bytes: 4096,
          },
        ],
      }
      addMockHistoryMessage(caption)
      server.use(
        http.get(`/chats/${INITIAL_CHAT_ID}/messages/search`, () =>
          HttpResponse.json({ messages: [caption], next_after_seq: targetSeq, has_more: false }),
        ),
      )
      renderThread(await authValue(), {})

      fireEvent.click(await screen.findByRole('button', { name: 'Поиск по сообщениям' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), {
        target: { value: caption.body },
      })
      await screen.findByTestId('chat-search-results')
      fireEvent.click(screen.getByRole('option', { name: new RegExp(caption.body) }))
      await waitFor(() => expect(bubble(targetSeq)).toHaveAttribute('data-highlighted', 'true'))

      const highlightedPhoto = bubble(targetSeq)?.querySelector('[data-photo-bubble]')
      expect(highlightedPhoto).toHaveClass(selectedBackground, 'shadow-none')
      expect(highlightedPhoto).not.toHaveClass('ring-2')
      expect(highlightedPhoto).not.toHaveClass('ring-primary')
    },
  )

  it.each([
    { targetSeq: 20, senderId: BOB_ID, selectedBackground: 'bg-[#E2E8F0]' },
    { targetSeq: 21, senderId: ALICE.id, selectedBackground: 'bg-[#B2E8EC]' },
  ])(
    'opens and highlights search result $targetSeq through History context',
    async ({ targetSeq, senderId, selectedBackground }) => {
      const requestedPaths: string[] = []
      server.events.on('request:start', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname)
      })
      server.use(
        http.get(`/chats/${INITIAL_CHAT_ID}/messages/search`, () =>
          HttpResponse.json({
            messages: [
              {
                id: messageId(targetSeq),
                chat_id: INITIAL_CHAT_ID,
                seq: targetSeq,
                sender_id: senderId,
                body: bodyOf(targetSeq),
                created_at: '2026-11-02T10:00:00Z',
              },
            ],
            next_after_seq: targetSeq,
            has_more: false,
          }),
        ),
      )
      renderThread(await authValue(), {})

      fireEvent.click(await screen.findByRole('button', { name: 'Поиск по сообщениям' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), {
        target: { value: bodyOf(targetSeq) },
      })
      await screen.findByTestId('chat-search-results')
      fireEvent.click(screen.getByRole('option', { name: new RegExp(bodyOf(targetSeq)) }))

      await waitFor(() => expect(bubble(targetSeq)).toHaveAttribute('data-highlighted', 'true'))
      const selectedBubble = screen.getByText(bodyOf(targetSeq)).parentElement
      expect(selectedBubble).toHaveClass(
        selectedBackground,
        'border-transparent',
        'shadow-none',
        'transition-none',
      )
      expect(selectedBubble).not.toHaveClass('ring-primary')
      expect(selectedBubble).not.toHaveClass('border-[#A5E8F0]')
      expect(selectedBubble).not.toHaveClass('bg-gradient-to-b')
      expect(selectedBubble).not.toHaveClass('shadow-[0_4px_12px_rgba(56,189,248,0.15)]')
      expect(requestedPaths).toContain(`/chats/${INITIAL_CHAT_ID}/messages/search`)
      expect(requestedPaths).toContain(
        `/chats/${INITIAL_CHAT_ID}/messages/${messageId(targetSeq)}/context`,
      )
      expect(screen.getByText(bodyOf(45))).toBeInTheDocument()
      expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()
    },
  )

  it('keeps the newest search target when an older context request resolves after a failure', async () => {
    let releaseFirstContext!: () => void
    let markFirstContextStarted!: () => void
    const firstContextGate = new Promise<void>((resolve) => {
      releaseFirstContext = resolve
    })
    const firstContextStarted = new Promise<void>((resolve) => {
      markFirstContextStarted = resolve
    })
    let secondContextAttempts = 0
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/search`, () =>
        HttpResponse.json({
          messages: [20, 80].map((seq) => ({
            id: messageId(seq),
            chat_id: INITIAL_CHAT_ID,
            seq,
            sender_id: BOB_ID,
            body: bodyOf(seq),
            created_at: '2026-11-02T10:00:00Z',
          })),
          next_after_seq: 80,
          has_more: false,
        }),
      ),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/:messageId/context`, async ({ params }) => {
        if (params.messageId === messageId(20)) {
          markFirstContextStarted()
          await firstContextGate
        } else if (params.messageId === messageId(80) && secondContextAttempts++ === 0) {
          return HttpResponse.json({ code: 'history_unavailable' }, { status: 503 })
        }
        return HttpResponse.json(
          getHistoryMessageContext(INITIAL_CHAT_ID, String(params.messageId), 50),
        )
      }),
    )
    renderThread(await authValue(), {})

    fireEvent.click(await screen.findByRole('button', { name: 'Поиск по сообщениям' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), {
      target: { value: 'Сообщение' },
    })
    await screen.findByTestId('chat-search-results')
    fireEvent.click(screen.getByRole('option', { name: new RegExp(bodyOf(20)) }))
    await firstContextStarted
    fireEvent.focus(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }))
    fireEvent.click(screen.getByRole('option', { name: new RegExp(bodyOf(80)) }))
    expect(
      await screen.findByText('Не удалось открыть сообщение. Повторите попытку.'),
    ).toBeInTheDocument()
    await act(async () => releaseFirstContext())
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))

    await waitFor(() => expect(bubble(80)).toHaveAttribute('data-highlighted', 'true'))
    expect(bubble(20)?.getAttribute('data-highlighted')).not.toBe('true')
  })

  it('closes search and discards an active result when the conversation changes', async () => {
    const secondChatId = '00000000-0000-4000-8000-000000000103'
    let releaseResponse!: () => void
    let markStarted!: () => void
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    const requestStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/search`, async () => {
        markStarted()
        await responseGate
        return HttpResponse.json({
          messages: [
            {
              id: messageId(20),
              chat_id: INITIAL_CHAT_ID,
              seq: 20,
              sender_id: BOB_ID,
              body: 'Старый результат',
              created_at: '2026-11-02T10:00:00Z',
            },
          ],
          next_after_seq: 20,
          has_more: false,
        })
      }),
    )
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)
    const view = render(threadTree(auth, {}, mockWs))

    fireEvent.click(await screen.findByRole('button', { name: 'Поиск по сообщениям' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), {
      target: { value: 'Старый результат' },
    })
    await requestStarted
    view.rerender(threadTree(auth, { chatId: secondChatId }, mockWs))
    await waitFor(() => expect(screen.queryByTestId('chat-search-panel')).not.toBeInTheDocument())
    await act(async () => releaseResponse())

    expect(screen.queryByText('Старый результат')).not.toBeInTheDocument()
  })

  it('blocks the chat and hides its history when search access is denied', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/search`, () =>
        HttpResponse.json({ code: 'forbidden' }, { status: 403 }),
      ),
    )
    renderThread(await authValue(), {})

    fireEvent.click(await screen.findByRole('button', { name: 'Поиск по сообщениям' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по сообщениям' }), {
      target: { value: 'Секрет' },
    })

    await waitFor(() => expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true))
    expect(screen.queryByTestId('chat-search-panel')).not.toBeInTheDocument()
    expect(bubble(20)).not.toBeInTheDocument()
  })

  it('does not stick to the bottom nor merge newer WS messages into the window', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(20) })
    await screen.findByText(bodyOf(20))

    expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'К последним сообщениям' })).toBeInTheDocument()
  })

  it('keeps the highlight for several seconds after scroll, then clears it', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(20) })
    await waitFor(() => expect(bubble(20)).toHaveAttribute('data-highlighted', 'true'))

    // HIGHLIGHT_MS = 2250: через ~1.2 с кольцо ещё на месте, затем снимается.
    await new Promise((r) => setTimeout(r, 1200))
    expect(bubble(20)).toHaveAttribute('data-highlighted', 'true')

    await waitFor(() => expect(bubble(20)).not.toHaveAttribute('data-highlighted'), {
      timeout: 3000,
    })
  }, 8_000)

  it('tells the parent the one-shot focus was consumed', async () => {
    const onFocusConsumed = vi.fn()
    renderThread(await authValue(), { focusMessageId: messageId(20), onFocusConsumed })

    await screen.findByText(bodyOf(20))
    expect(onFocusConsumed).toHaveBeenCalledTimes(1)
  })

  it('continues normal after_seq pagination from the bottom of the window', async () => {
    const afterRequests: string[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname === `/chats/${INITIAL_CHAT_ID}/messages`) {
        afterRequests.push(url.search)
      }
    })

    renderThread(await authValue(), { focusMessageId: messageId(20) })
    await screen.findByText(bodyOf(20))

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 1590
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    expect(await screen.findByText(bodyOf(46))).toBeInTheDocument()
    expect(screen.getByText(bodyOf(95))).toBeInTheDocument()
    expect(afterRequests).toContain('?after_seq=45&limit=50')
    // The window is unchanged on the older side and still has more after seq 95.
    expect(screen.getByText('Привет, Боб!')).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()
  })

  it('continues before_seq pagination upwards from the window', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(60) })
    await screen.findByText(bodyOf(60))
    // limit 50 → seq 36..85, older side still has seq 1..35.
    expect(screen.queryByText(bodyOf(35))).not.toBeInTheDocument()

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    expect(await screen.findByText(bodyOf(35))).toBeInTheDocument()
    expect(screen.getByText('Привет, Боб!')).toBeInTheDocument()
  })

  it('returns to the latest messages from the window', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(20) })
    await screen.findByText(bodyOf(20))

    fireEvent.click(screen.getByRole('button', { name: 'К последним сообщениям' }))

    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText(bodyOf(20))).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'К последним сообщениям' })).not.toBeInTheDocument()
  })

  it.each([
    ['button', 20],
    ['scroll', 20],
    ['scroll with own messages at the end', 20],
    ['button at the tail', TOTAL],
  ] as const)(
    'keeps strict public read in a Later window until reaching the end by %s',
    async (navigation, targetSeq) => {
      const seen = new Set<number>()
      let visibleSeq: number = targetSeq
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          readonly callback: IntersectionObserverCallback

          constructor(callback: IntersectionObserverCallback) {
            this.callback = callback
          }

          observe(target: HTMLElement) {
            const seq = Number(target.dataset.seq)
            if (seq !== visibleSeq) return
            queueMicrotask(() => {
              seen.add(seq)
              const rect = target.getBoundingClientRect()
              this.callback(
                [
                  {
                    target,
                    isIntersecting: true,
                    intersectionRatio: 1,
                    boundingClientRect: rect,
                    intersectionRect: new DOMRect(0, 0, 100, 100),
                    rootBounds: null,
                    time: 0,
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
        },
      )
      const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
      renderThread(await authValue(), { focusMessageId: messageId(targetSeq) }, mockWs)

      await waitFor(() => {
        expect(seen.has(targetSeq)).toBe(true)
        expect(mockWs.receivedReceipts).toContainEqual(
          expect.objectContaining({
            type: 'message.delivered',
            payload: { chat_id: INITIAL_CHAT_ID, seq: TOTAL },
          }),
        )
      })
      const reads = () => mockWs.receivedReceipts.filter((event) => event.type === 'message.read')
      expect(reads()).toEqual([])

      if (navigation.startsWith('button')) {
        visibleSeq = TOTAL
        fireEvent.click(screen.getByRole('button', { name: 'К последним сообщениям' }))
      } else {
        const scroller = screen.getByTestId('chat-thread-scroll')
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
        scroller.scrollTop = 1590
        fireEvent.scroll(scroller)
        expect(await screen.findByText(bodyOf(95))).toBeInTheDocument()
        expect(reads()).toEqual([])
        visibleSeq = navigation === 'scroll' ? TOTAL : 119
        fireEvent.scroll(scroller)
      }

      await waitFor(() => {
        const expectedSeq = navigation === 'scroll with own messages at the end' ? 20 : TOTAL
        expect(reads().at(-1)).toEqual(
          expect.objectContaining({ payload: { chat_id: INITIAL_CHAT_ID, seq: expectedSeq } }),
        )
      })
    },
  )

  it('on 404 drops the Later entry, says the message is unavailable and shows the chat', async () => {
    const missingId = '20000000-0000-4000-8000-0000000000ff'
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: {
          id: missingId,
          chat_id: INITIAL_CHAT_ID,
          seq: 3,
          sender_id: BOB_ID,
          body: 'Исчезнувшее',
          created_at: '2026-11-14T15:00:00Z',
        },
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    renderThread(await authValue(), { focusMessageId: missingId })
    await waitFor(() => expect(screen.getByTestId('later-count')).toHaveTextContent('1'))

    expect(await screen.findByText('Сообщение недоступно')).toBeInTheDocument()
    expect(screen.getByTestId('chat-thread-scroll')).not.toHaveTextContent('Сообщение недоступно')
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('later-count')).toHaveTextContent('0'))
  })

  it('clears previously loaded chat text when jump hits 404 context and 403 history after revoke', async () => {
    const targetId = messageId(10)
    seedLaterMocks([
      {
        id: '98fcaed4-d453-4cba-b561-4100fe7aa314',
        message: {
          id: targetId,
          chat_id: INITIAL_CHAT_ID,
          seq: 10,
          sender_id: BOB_ID,
          body: bodyOf(10),
          created_at: '2026-11-02T10:00:00Z',
        },
        due_at: null,
        created_at: '2026-11-14T15:00:00Z',
        updated_at: '2026-11-14T15:00:00Z',
      },
    ])
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [focus, setFocus] = useState<string | null>(null)
      return (
        <>
          <button type="button" onClick={() => setFocus(targetId)}>
            jump
          </button>
          <LaterCount />
          <ChatThread
            chatId={INITIAL_CHAT_ID}
            peerUsername="bob_2"
            focusMessageId={focus}
            onFocusConsumed={() => setFocus(null)}
          />
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('later-count')).toHaveTextContent('1'))

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${targetId}/context`, () =>
        HttpResponse.json({ code: 'not_found', message: 'Сообщение недоступно.' }, { status: 404 }),
      ),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        ),
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'jump' }))

    expect(await screen.findByText('Сообщение недоступно')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('later-count')).toHaveTextContent('0'))
    // History 403 после context 404 может завершиться чуть позже notice/Later.
    await waitFor(() => {
      expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
      expect(screen.queryByText(bodyOf(10))).not.toBeInTheDocument()
    })
  })

  it('does not merge the previous page into a context window that is still loading', async () => {
    let release: () => void = () => undefined
    const contextReady = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, async () => {
        await contextReady
        return HttpResponse.json({
          target_message_id: messageId(20),
          messages: Array.from({ length: 45 }, (_, index) => {
            const seq = index + 1
            return {
              id: messageId(seq),
              chat_id: INITIAL_CHAT_ID,
              seq,
              sender_id: BOB_ID,
              body: bodyOf(seq),
              created_at: '2026-11-02T10:00:00Z',
            }
          }),
          next_before_seq: 1,
          next_after_seq: 45,
          has_more_before: false,
          has_more_after: true,
        })
      }),
    )
    const beforeRequests: string[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/messages') && url.searchParams.has('before_seq')) {
        beforeRequests.push(url.searchParams.get('before_seq') ?? '')
      }
    })

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [focus, setFocus] = useState<string | null>(null)
      return (
        <>
          <button type="button" onClick={() => setFocus(messageId(20))}>
            jump
          </button>
          <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" focusMessageId={focus} />
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'jump' }))

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    release()

    expect(await screen.findByText(bodyOf(20))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(70))).not.toBeInTheDocument()
    expect(beforeRequests).toEqual([])
  })

  it('keeps the target on a temporary error and retries the context', async () => {
    let calls = 0
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, () => {
        calls += 1
        if (calls === 1) {
          return HttpResponse.json(
            { code: 'service_unavailable', message: 'down' },
            { status: 503 },
          )
        }
        return HttpResponse.json({
          target_message_id: messageId(20),
          messages: [
            {
              id: messageId(20),
              chat_id: INITIAL_CHAT_ID,
              seq: 20,
              sender_id: BOB_ID,
              body: bodyOf(20),
              created_at: '2026-11-02T10:00:00Z',
            },
          ],
          next_before_seq: 20,
          next_after_seq: 20,
          has_more_before: true,
          has_more_after: true,
        })
      }),
    )
    renderThread(await authValue(), { focusMessageId: messageId(20) })

    expect(await screen.findByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.queryByText('Сообщение недоступно')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))

    expect(await screen.findByText(bodyOf(20))).toBeInTheDocument()
    await waitFor(() => expect(bubble(20)).toHaveAttribute('data-highlighted', 'true'))
    expect(calls).toBe(2)
  })

  it('clears the thread when before_seq pagination is denied with 403', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(60) })
    await screen.findByText(bodyOf(60))

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    await waitFor(() => {
      expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()
      expect(screen.queryByText(bodyOf(35))).not.toBeInTheDocument()
      expect(screen.queryByText('Привет, Боб!')).not.toBeInTheDocument()
    })
  })

  it('clears the thread when after_seq pagination is denied with 403', async () => {
    renderThread(await authValue(), { focusMessageId: messageId(20) })
    await screen.findByText(bodyOf(20))

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 1590
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(await screen.findByText(bodyOf(46))).toBeInTheDocument()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('after_seq')) return
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )

    await act(async () => {
      scroller.scrollTop = 1590
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    await waitFor(() => {
      expect(screen.queryByText(bodyOf(46))).not.toBeInTheDocument()
      expect(screen.queryByText(bodyOf(20))).not.toBeInTheDocument()
      expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()
    })
  })

  it('keeps access block after leave so a later 503 does not revive WS-cached messages', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            leave
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          {open ? <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" /> : null}
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    await waitFor(() => {
      expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    expect(screen.queryByTestId('chat-thread-scroll')).not.toBeInTheDocument()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'open' }))

    expect(await screen.findByText(/Не удалось загрузить сообщения/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
  })

  it('keeps already-loaded messages visible after a temporary 503 on context jump', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [focus, setFocus] = useState<string | null>(null)
      return (
        <>
          <button type="button" onClick={() => setFocus(messageId(20))}>
            jump
          </button>
          <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" focusMessageId={focus} />
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'jump' }))

    expect(await screen.findByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText(staleBody)).toBeInTheDocument()
  })

  it('keeps Retry after a 503 jump in an open chat when the user scrolls up', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )
    const beforeRequests: string[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/messages') && url.searchParams.has('before_seq')) {
        beforeRequests.push(url.searchParams.get('before_seq') ?? '')
      }
    })

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [focus, setFocus] = useState<string | null>(null)
      return (
        <>
          <button type="button" onClick={() => setFocus(messageId(20))}>
            jump
          </button>
          <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" focusMessageId={focus} />
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'jump' }))

    expect(await screen.findByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })

    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(20))).not.toBeInTheDocument()
    expect(beforeRequests).toEqual([])
  })

  it('hides the feed when a late 403 from superseded before_seq pagination arrives after a 503 jump', async () => {
    const auth = await authValue()
    renderJumpHarness(auth, messageId(60), messageId(20))
    await screen.findByText(bodyOf(60))

    let releasePage: () => void = () => undefined
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve
    })
    let beforeStarted = false
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        beforeStarted = true
        await pageGate
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFor(() => expect(beforeStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'jump' }))
    expect(await screen.findByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.getByText(bodyOf(60))).toBeInTheDocument()

    releasePage()

    await waitFor(() => {
      expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()
      expect(screen.queryByText('Привет, Боб!')).not.toBeInTheDocument()
    })
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)
  })

  it('keeps context window bounds on a 503 second jump so newer WS messages stay out', async () => {
    const auth = await authValue()
    renderJumpHarness(auth, messageId(20), messageId(21))
    expect(await screen.findByText(bodyOf(20))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(21)}/context`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'jump' }))

    expect(await screen.findByText(/Не удалось открыть сообщение/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.getByText(bodyOf(20))).toBeInTheDocument()
    // Дать WS-снимку шанс просочиться в ленту рядом с Retry.
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()
    expect(screen.getByText(bodyOf(20))).toBeInTheDocument()
  })

  it('scopes access blocks to the user: Bob does not inherit Alice 403 block on 503', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        ),
      ),
    )
    const aliceView = renderJumpHarness(await authValue(), null, null)
    await waitFor(() => expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true))
    expect(isChatAccessBlocked(BOB.id, INITIAL_CHAT_ID)).toBe(false)
    aliceView.unmount()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 }),
      ),
    )
    renderJumpHarness(await bobAuthValue(), null, null, BOB_ID)

    expect(await screen.findByText(/Не удалось загрузить сообщения/)).toBeInTheDocument()
    // Нет блокировки: WS-сообщение Боба (отправка) попадает в ленту рядом с Retry.
    fireEvent.change(screen.getByLabelText('Сообщение'), { target: { value: 'Привет от Боба' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    // Ключ строки меняется при ack, поэтому проверяем через waitFor, а не по найденному узлу.
    await waitFor(() => expect(screen.getByText('Привет от Боба')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('отправлено')).toBeInTheDocument())
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)
    expect(isChatAccessBlocked(BOB.id, INITIAL_CHAT_ID)).toBe(false)
  })

  it('hides remounted chat when a delayed 403 arrives after reopen 503 (same session)', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            leave
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          {open ? <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" /> : null}
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )

    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()

    let releasePage: () => void = () => undefined
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve
    })
    let beforeStarted = false
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        beforeStarted = true
        await pageGate
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFor(() => expect(beforeStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    expect(screen.queryByTestId('chat-thread-scroll')).not.toBeInTheDocument()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, ({ request }) => {
        const url = new URL(request.url)
        if (url.searchParams.has('before_seq')) {
          // Старый in-flight before_seq уже стартовал на предыдущем handler.
          return undefined
        }
        return HttpResponse.json({ code: 'service_unavailable', message: 'down' }, { status: 503 })
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    expect(await screen.findByText(/Не удалось загрузить сообщения/)).toBeInTheDocument()
    // До отпускания 403 кэш/WS ещё может быть виден рядом с Retry.
    expect(screen.getByText(staleBody)).toBeInTheDocument()

    await act(async () => {
      releasePage()
    })

    await waitFor(() => {
      expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
    })
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)
  })

  it('hides the feed when a delayed before_seq 403 arrives after a later context 200', async () => {
    const auth = await authValue()
    renderJumpHarness(auth, messageId(60), messageId(20))
    await screen.findByText(bodyOf(60))

    let releasePage: () => void = () => undefined
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve
    })
    let beforeStarted = false
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        beforeStarted = true
        await pageGate
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFor(() => expect(beforeStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'jump' }))
    expect(await screen.findByText(bodyOf(20))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(TOTAL))).not.toBeInTheDocument()

    await act(async () => {
      releasePage()
    })

    await waitFor(() => {
      expect(screen.queryByText(bodyOf(20))).not.toBeInTheDocument()
      expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()
      expect(screen.queryByText('Привет, Боб!')).not.toBeInTheDocument()
    })
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)
  })

  it('keeps the feed hidden when an older 200 finishes after a newer denial, then restores after a post-denial load', async () => {
    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [open, setOpen] = useState(true)
      const [focus, setFocus] = useState<string | null>(messageId(60))
      return (
        <>
          <button type="button" onClick={() => setFocus(messageId(20))}>
            jump
          </button>
          <button type="button" onClick={() => setOpen(false)}>
            leave
          </button>
          <button
            type="button"
            onClick={() => {
              setFocus(null)
              setOpen(true)
            }}
          >
            open
          </button>
          {open ? (
            <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" focusMessageId={focus} />
          ) : null}
        </>
      )
    }

    render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
    await screen.findByText(bodyOf(60))

    let releaseOlder: () => void = () => undefined
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve
    })
    let olderStarted = false
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        olderStarted = true
        await olderGate
        // Успех после отказа: поколение запроса старше последнего denial.
        return HttpResponse.json({
          messages: [
            {
              id: messageId(35),
              chat_id: INITIAL_CHAT_ID,
              seq: 35,
              sender_id: BOB_ID,
              body: bodyOf(35),
              created_at: '2026-11-02T10:00:00Z',
            },
          ],
          next_before_seq: null,
          next_after_seq: 35,
          has_more_before: false,
          has_more_after: true,
        })
      }),
      http.get(`/chats/${INITIAL_CHAT_ID}/messages/${messageId(20)}/context`, () =>
        HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        ),
      ),
    )

    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await waitFor(() => expect(olderStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'jump' }))
    await waitFor(() => expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true))
    expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()

    await act(async () => {
      releaseOlder()
    })
    // Дать устаревшему 200 шанс ошибочно вернуть ленту.
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText(bodyOf(35))).not.toBeInTheDocument()
    expect(screen.queryByText(bodyOf(60))).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: messageId(TOTAL),
              chat_id: INITIAL_CHAT_ID,
              seq: TOTAL,
              sender_id: BOB_ID,
              body: bodyOf(TOTAL),
              created_at: '2026-11-02T10:00:00Z',
            },
          ],
          next_before_seq: TOTAL,
          next_after_seq: null,
          has_more_before: true,
          has_more_after: false,
        }),
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)
  })

  /** leave/open harness для сценариев «старый запрос из закрытого окна отказывает в доступе». */
  function renderLeaveOpenHarness(auth: AuthContextValue) {
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)

    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            leave
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          {open ? <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" /> : null}
        </>
      )
    }

    return render(
      <AuthContext.Provider value={auth}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <Harness />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
  }

  async function scrollToTopOfThread() {
    const scroller = screen.getByTestId('chat-thread-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    await act(async () => {
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
  }

  it('shows an access error with Retry when a late 403 hides a ready remounted window, then restores after a post-denial load', async () => {
    renderLeaveOpenHarness(await authValue())
    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()

    let releaseDenied: () => void = () => undefined
    const deniedGate = new Promise<void>((resolve) => {
      releaseDenied = resolve
    })
    let beforeStarted = false
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (!url.searchParams.has('before_seq')) return
        beforeStarted = true
        await deniedGate
        return HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        )
      }),
    )
    await scrollToTopOfThread()
    await waitFor(() => expect(beforeStarted).toBe(true))

    // Новое окно сразу получает History 200 (ready), старый before_seq всё ещё в полёте.
    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)

    await act(async () => {
      releaseDenied()
    })

    expect(await screen.findByText(/Нет доступа к сообщениям/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)

    // Запрос, начатый после отказа, возвращает ленту и снимает блокировку.
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    expect(screen.queryByText(/Нет доступа к сообщениям/)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)
  })

  it('shows access denied with Retry immediately when a late 403 lands during loading, ignores the old 200 and restores after Retry', async () => {
    renderLeaveOpenHarness(await authValue())
    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()

    let releaseDenied: () => void = () => undefined
    const deniedGate = new Promise<void>((resolve) => {
      releaseDenied = resolve
    })
    let releaseHistory: () => void = () => undefined
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve
    })
    let beforeStarted = false
    let historyStarted = 0
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (url.searchParams.has('before_seq')) {
          beforeStarted = true
          await deniedGate
          return HttpResponse.json(
            { code: 'chat_membership_required', message: 'Chat membership is required' },
            { status: 403 },
          )
        }
        historyStarted += 1
        // Только первый (ремаунтный, до отказа) запрос зависает; Retry идёт стандартным handler.
        if (historyStarted > 1) return undefined
        await historyGate
        // Дальше — стандартный 200 из общих handlers (запрос начат до отказа).
        return undefined
      }),
    )
    await scrollToTopOfThread()
    await waitFor(() => expect(beforeStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    await waitFor(() => expect(historyStarted).toBe(1))

    // Поздний 403 приходит, пока новое окно ещё в loading: отказ и Retry видны сразу.
    await act(async () => {
      releaseDenied()
    })
    await waitFor(() => expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true))
    expect(await screen.findByText(/Нет доступа к сообщениям/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Загрузка сообщений')).not.toBeInTheDocument()

    // Retry стартует новый loadInitial, пока старый History ещё в полёте.
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    expect(screen.queryByText(/Нет доступа к сообщениям/)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)

    // Старый 200 (начат до отказа) устарел и не затирает новую попытку.
    await act(async () => {
      releaseHistory()
    })
    expect(screen.getByText(staleBody)).toBeInTheDocument()
    expect(screen.queryByText(/Нет доступа к сообщениям/)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)
  })

  it('does not restore the feed from an old 200 released before Retry after an immediate denial during loading', async () => {
    renderLeaveOpenHarness(await authValue())
    const staleBody = bodyOf(TOTAL)
    expect(await screen.findByText(staleBody)).toBeInTheDocument()

    let releaseDenied: () => void = () => undefined
    const deniedGate = new Promise<void>((resolve) => {
      releaseDenied = resolve
    })
    let releaseHistory: () => void = () => undefined
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve
    })
    let beforeStarted = false
    let historyStarted = 0
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, async ({ request }) => {
        const url = new URL(request.url)
        if (url.searchParams.has('before_seq')) {
          beforeStarted = true
          await deniedGate
          return HttpResponse.json(
            { code: 'chat_membership_required', message: 'Chat membership is required' },
            { status: 403 },
          )
        }
        historyStarted += 1
        if (historyStarted > 1) return undefined
        await historyGate
        return undefined
      }),
    )
    await scrollToTopOfThread()
    await waitFor(() => expect(beforeStarted).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'leave' }))
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    await waitFor(() => expect(historyStarted).toBe(1))

    await act(async () => {
      releaseDenied()
    })
    expect(await screen.findByText(/Нет доступа к сообщениям/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()

    // Старый 200 из прошлого поколения не восстанавливает ленту и не снимает блокировку.
    await act(async () => {
      releaseHistory()
    })
    expect(screen.getByText(/Нет доступа к сообщениям/)).toBeInTheDocument()
    expect(screen.queryByText(staleBody)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText(staleBody)).toBeInTheDocument()
    expect(screen.queryByText(/Нет доступа к сообщениям/)).not.toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID)).toBe(false)
  })

  it('disables Send and keeps the draft while the chat access is blocked', async () => {
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, TOTAL)
    render(
      <AuthContext.Provider value={await authValue()}>
        <WsProvider webSocketFactory={mockWs.webSocketFactory} disableApiMockSocket>
          <MemoryRouter>
            <LaterRemindersProvider>
              <ChatThread chatId={INITIAL_CHAT_ID} peerUsername="bob_2" />
            </LaterRemindersProvider>
          </MemoryRouter>
        </WsProvider>
      </AuthContext.Provider>,
    )
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()

    // Общий отказ приходит из другого окна/запроса.
    act(() => {
      recordChatAccessDenial(ALICE.id, 0, INITIAL_CHAT_ID)
    })
    expect(await screen.findByText(/Нет доступа к сообщениям/)).toBeInTheDocument()

    const input = screen.getByLabelText('Сообщение')
    const sendButton = screen.getByRole('button', { name: 'Отправить' })
    const draftText = 'черновик при блокировке'
    fireEvent.change(input, { target: { value: draftText } })
    expect(input).toHaveValue(draftText)
    expect(sendButton).toBeDisabled()

    // Submit (Enter) тоже не отправляет и не очищает черновик.
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(input).toHaveValue(draftText)
    expect(mockWs.received.map((event) => event.payload.body)).not.toContain(draftText)

    // После Retry и восстановления доступа черновик цел, отправка снова доступна.
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    expect(screen.getByLabelText('Сообщение')).toHaveValue(draftText)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Отправить' })).toBeEnabled())
  })

  it('keeps Later context bounds and blocks public read after WS reconnect', async () => {
    // UNREAD-11: S=42 ниже окна Later вокруг M=200; после reconnect первый after_seq=S, не max окна.
    const SAVED_CURSOR = 42
    const TARGET = 200
    const HISTORY_END = 250
    const CATCH_UP_LIMIT = 100
    const EARLIER_INCOMING = 198
    seedHistoryRange(TOTAL + 1, HISTORY_END)

    const seen = new Set<number>()
    const visibleSeq = TARGET
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        readonly callback: IntersectionObserverCallback

        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback
        }

        observe(target: HTMLElement) {
          const seq = Number(target.dataset.seq)
          if (seq !== visibleSeq) return
          queueMicrotask(() => {
            seen.add(seq)
            const rect = target.getBoundingClientRect()
            this.callback(
              [
                {
                  target,
                  isIntersecting: true,
                  intersectionRatio: 1,
                  boundingClientRect: rect,
                  intersectionRect: new DOMRect(0, 0, 100, 100),
                  rootBounds: null,
                  time: 0,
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
      },
    )

    let allowCatchUp = false
    const recoveryAfterSeqs: string[] = []
    let releaseCatchUp = () => {}
    const catchUpGate = new Promise<void>((resolve) => {
      releaseCatchUp = resolve
    })
    server.use(
      savedCursorHistoryHandler(SAVED_CURSOR, async (after, limit) => {
        if (!allowCatchUp) return null
        recoveryAfterSeqs.push(String(after))
        if (recoveryAfterSeqs.length > 1) await catchUpGate
        return HttpResponse.json(getHistoryMessagePage(INITIAL_CHAT_ID, { afterSeq: after, limit }))
      }),
    )

    const auth = await authValue()
    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, HISTORY_END)
    const view = renderThread(auth, { focusMessageId: messageId(TARGET) }, mockWs)

    expect(await screen.findByText(bodyOf(TARGET))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(HISTORY_END))).not.toBeInTheDocument()
    await waitFor(() => {
      expect(seen.has(TARGET)).toBe(true)
      expect(seen.has(EARLIER_INCOMING)).toBe(false)
      expect(screen.getByTestId('history-sync-cursor').textContent).toBe(
        `ready:${SAVED_CURSOR}:connected:0`,
      )
    })
    const reads = () => mockWs.receivedReceipts.filter((event) => event.type === 'message.read')
    expect(reads()).toEqual([])

    allowCatchUp = true
    await act(async () => {
      mockWs.disconnectAll()
    })

    // Без disconnectAll recovery не стартует; max(S, contextTop) дал бы первый after_seq=200/225.
    // Вторая страница удержана: курсор стоит на S, пока догрузка 43..250 не завершена.
    await waitFor(
      () => {
        expect(recoveryAfterSeqs).toEqual([
          String(SAVED_CURSOR),
          String(SAVED_CURSOR + CATCH_UP_LIMIT),
        ])
        expect(screen.getByTestId('history-sync-cursor').textContent).toBe(
          `syncing:${SAVED_CURSOR}:connected:0`,
        )
      },
      { timeout: 4_000 },
    )
    expect(reads()).toEqual([])

    releaseCatchUp()
    await waitFor(() => {
      expect(screen.getByTestId('history-sync-cursor').textContent).toBe(
        `ready:${HISTORY_END}:connected:1`,
      )
    })
    // Только сплошные страницы от S: прыжок через окно контекста (…→200/225) недопустим.
    expect(recoveryAfterSeqs).toEqual([
      String(SAVED_CURSOR),
      String(SAVED_CURSOR + CATCH_UP_LIMIT),
      String(SAVED_CURSOR + 2 * CATCH_UP_LIMIT),
    ])
    expect(await screen.findByText(bodyOf(TARGET))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(HISTORY_END))).not.toBeInTheDocument()
    expect(seen.has(EARLIER_INCOMING)).toBe(false)
    expect(reads()).toEqual([])
    expect(screen.getByRole('button', { name: 'К последним сообщениям' })).toBeInTheDocument()

    // Догрузка сплошная: в хранилище клиента 43..250 ровно по одному разу, без дыр и дублей.
    expectStoredSeqRange(SAVED_CURSOR + 1, HISTORY_END)

    // seq=43 вне DOM окна Later вокруг M, но после recovery прыжок к нему открывает сообщение.
    const FIRST_CAUGHT_UP = SAVED_CURSOR + 1
    expect(bubble(FIRST_CAUGHT_UP)).toBeNull()
    view.rerender(threadTree(auth, { focusMessageId: messageId(FIRST_CAUGHT_UP) }, mockWs))
    expect(await screen.findByText(bodyOf(FIRST_CAUGHT_UP))).toBeInTheDocument()
    expect(bubble(FIRST_CAUGHT_UP)).toHaveAttribute('data-seq', String(FIRST_CAUGHT_UP))
    expect(screen.queryByText(bodyOf(TARGET))).not.toBeInTheDocument()
    expect(screen.getByTestId('history-sync-cursor').textContent).toBe(
      `ready:${HISTORY_END}:connected:1`,
    )
    expect(reads()).toEqual([])
  })

  it('does not advance the public synced cursor when an intermediate catch-up page fails', async () => {
    // UNREAD-11: страница after_seq=S проходит, следующая (after_seq=S+100) падает 500.
    // Курсор фиксируется только по завершении всей догрузки, поэтому публичный остаётся S=42,
    // а не 142 (хвост успешной страницы) и не любая позиция внутри упавшей страницы.
    const SAVED_CURSOR = 42
    const TARGET = 200
    const HISTORY_END = 250
    const CATCH_UP_LIMIT = 100
    const FAILING_AFTER = SAVED_CURSOR + CATCH_UP_LIMIT
    seedHistoryRange(TOTAL + 1, HISTORY_END)

    let allowCatchUp = false
    let failIntermediatePage = true
    const recoveryAfterSeqs: number[] = []
    let releaseFailure = () => {}
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve
    })
    server.use(
      savedCursorHistoryHandler(SAVED_CURSOR, async (after, limit) => {
        if (!allowCatchUp) return null
        recoveryAfterSeqs.push(after)
        if (after === FAILING_AFTER && failIntermediatePage) {
          failIntermediatePage = false
          await failureGate
          return HttpResponse.json(
            { code: 'internal_error', message: 'Internal server error' },
            { status: 500 },
          )
        }
        return HttpResponse.json(getHistoryMessagePage(INITIAL_CHAT_ID, { afterSeq: after, limit }))
      }),
    )

    const mockWs = new MockWebSocketServer({ senderId: ALICE.id })
    mockWs.ensureSequenceAtLeast(INITIAL_CHAT_ID, HISTORY_END)
    renderThread(await authValue(), { focusMessageId: messageId(TARGET) }, mockWs)
    const cursorProbe = () => screen.getByTestId('history-sync-cursor').textContent

    expect(await screen.findByText(bodyOf(TARGET))).toBeInTheDocument()
    await waitFor(() => expect(cursorProbe()).toBe(`ready:${SAVED_CURSOR}:connected:0`))

    allowCatchUp = true
    await act(async () => {
      mockWs.disconnectAll()
    })

    await waitFor(
      () => {
        expect(recoveryAfterSeqs).toEqual([SAVED_CURSOR, FAILING_AFTER])
        expect(cursorProbe()).toBe(`syncing:${SAVED_CURSOR}:connected:0`)
      },
      { timeout: 4_000 },
    )

    // Ответ 500 отпускаем на реальных таймерах, чтобы retry history сработал сам.
    await act(async () => {
      releaseFailure()
    })
    await waitFor(() => expect(cursorProbe()).toBe(`error:${SAVED_CURSOR}:connected:0`))
    expect(probedWsClient?.getSyncedCursor(INITIAL_CHAT_ID)).toBe(SAVED_CURSOR)
    // Ничего из упавшей страницы (143..242) и дальше в хранилище не попало.
    const stored = probedWsClient?.getSnapshot().messages ?? []
    expect(
      stored.filter(
        (message) =>
          message.chat_id === INITIAL_CHAT_ID.toLowerCase() && message.seq > FAILING_AFTER,
      ),
    ).toEqual([])
    expect(screen.getByText(bodyOf(TARGET))).toBeInTheDocument()
    expect(screen.queryByText(bodyOf(HISTORY_END))).not.toBeInTheDocument()

    // Retry начинает снова с зафиксированного S и докачивает 43..250 без дыр и дублей.
    await waitFor(() => expect(cursorProbe()).toBe(`ready:${HISTORY_END}:connected:1`), {
      timeout: 3_000,
    })
    expect(recoveryAfterSeqs).toEqual([
      SAVED_CURSOR,
      FAILING_AFTER,
      SAVED_CURSOR,
      FAILING_AFTER,
      SAVED_CURSOR + 2 * CATCH_UP_LIMIT,
    ])
    expectStoredSeqRange(SAVED_CURSOR + 1, HISTORY_END)
  })

  it('isolates access blocks across coordinatorEpoch with the same user.id', async () => {
    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json(
          { code: 'chat_membership_required', message: 'Chat membership is required' },
          { status: 403 },
        ),
      ),
    )
    const first = await authValue()
    const firstView = renderJumpHarness(first, null, null)
    await waitFor(() => expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID, 0)).toBe(true))
    firstView.unmount()

    server.use(
      http.get(`/chats/${INITIAL_CHAT_ID}/messages`, () =>
        HttpResponse.json({
          messages: [
            {
              id: messageId(TOTAL),
              chat_id: INITIAL_CHAT_ID,
              seq: TOTAL,
              sender_id: BOB_ID,
              body: bodyOf(TOTAL),
              created_at: '2026-11-02T10:00:00Z',
            },
          ],
          next_before_seq: TOTAL,
          next_after_seq: null,
          has_more_before: true,
          has_more_after: false,
        }),
      ),
    )
    const second = { ...first, coordinatorEpoch: 1, accessToken: first.accessToken }
    renderJumpHarness(second, null, null)
    expect(await screen.findByText(bodyOf(TOTAL))).toBeInTheDocument()
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID, 0)).toBe(true)
    expect(isChatAccessBlocked(ALICE.id, INITIAL_CHAT_ID, 1)).toBe(false)
  })
})
