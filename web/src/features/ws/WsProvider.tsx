import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { SoundContext } from '@/features/notifications/sound-context'
import { refresh as refreshRequest } from '@/api/auth'
import { ApiError } from '@/api/client'
import { getMessageHistory } from '@/api/history'
import { useAuth } from '@/features/auth/useAuth'
import {
  getSharedRefreshCoordinator,
  isFinalRefreshFailure,
  RefreshCancelledError,
  RefreshTimeoutError,
} from '@/features/auth/refreshCoordinator'
import { createChatListReader } from '@/features/ws/chatListReader'
import { idleSnapshot, WsContext } from '@/features/ws/ws-context'
import {
  MessengerWebSocketClient,
  type AuthAdapter,
  type HistoryAdapter,
  type WebSocketClientSnapshot,
  type WebSocketFactory,
} from '@/ws'
import { MockWebSocketServer } from '@/ws/mock/server'

const idleChatList = createChatListReader()

interface WsProviderProps {
  children: ReactNode
  /** Подмена фабрики сокетов (Vitest / MockWebSocketServer). */
  webSocketFactory?: WebSocketFactory
  /** Не поднимать in-memory mock при VITE_API_MOCK (например, в unit-тестах с явной фабрикой). */
  disableApiMockSocket?: boolean
}

/**
 * Держит один MessengerWebSocketClient на сессию: start при login, stop при logout.
 * HistoryAdapter кормит after_seq recovery; AuthAdapter — refresh cookie.
 */
export function WsProvider({
  children,
  webSocketFactory,
  disableApiMockSocket = false,
}: WsProviderProps) {
  const { user, accessToken, isAuthenticated, coordinatorEpoch } = useAuth()
  const sounds = useContext(SoundContext)
  const clientRef = useRef<MessengerWebSocketClient | null>(null)
  const mockServerRef = useRef<MockWebSocketServer | null>(null)
  const [connection, setConnection] = useState<{
    client: MessengerWebSocketClient
    chatList: ReturnType<typeof createChatListReader>
    snapshot: WebSocketClientSnapshot
  } | null>(null)
  const userId = user?.id
  const chatList = useMemo(
    () => (isAuthenticated && userId ? createChatListReader() : idleChatList),
    // A new auth session owns a new reader even when its user ID is the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coordinatorEpoch, isAuthenticated, userId],
  )

  const authAdapter = useMemo<AuthAdapter>(
    () => ({
      async refreshAccessToken() {
        try {
          const session = await getSharedRefreshCoordinator((signal) =>
            refreshRequest({ signal }),
          ).requestRefresh()
          return { kind: 'success', accessToken: session.access_token }
        } catch (error) {
          if (error instanceof RefreshCancelledError || isFinalRefreshFailure(error)) {
            return { kind: 'unauthorized' }
          }
          if (error instanceof RefreshTimeoutError) {
            return { kind: 'temporary_failure' }
          }
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            return { kind: 'unauthorized' }
          }
          return { kind: 'temporary_failure' }
        }
      },
    }),
    [],
  )

  const historyAdapter = useMemo<HistoryAdapter>(
    () => ({
      async listChats(token, mode) {
        // A request started before reconnect may contain stale unread counts.
        if (mode === 'reconnect') chatList.invalidate()
        const response = await chatList.load(token, mode === 'initial')
        return response.chats.map((chat) => ({ id: chat.id }))
      },
      async getMessages(chatId, token, options) {
        const page = await getMessageHistory(chatId, token, {
          afterSeq: options.afterSeq,
          limit: options.limit,
        })
        const last = page.messages.at(-1)
        if (last && mockServerRef.current) {
          mockServerRef.current.ensureSequenceAtLeast(chatId, last.seq)
        }
        return {
          messages: page.messages,
          next_after_seq: page.next_after_seq,
          has_more_after: page.has_more_after,
        }
      },
    }),
    [chatList],
  )

  useEffect(() => {
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    const timer = window.setTimeout(() => {
      if (cancelled) return

      if (!isAuthenticated || !user || !accessToken) {
        clientRef.current?.stop()
        clientRef.current = null
        mockServerRef.current = null
        setConnection(null)
        return
      }

      // Клиент живёт на user.id: refresh JWT идёт через AuthAdapter, без reconnect.
      let factory = webSocketFactory
      if (!factory && !disableApiMockSocket && import.meta.env.VITE_API_MOCK === 'true') {
        const mock = new MockWebSocketServer({ senderId: user.id })
        mockServerRef.current = mock
        factory = mock.webSocketFactory
      }

      const next = new MessengerWebSocketClient({
        accessToken,
        currentUserId: user.id,
        onNewIncoming: sounds?.incoming,
        auth: authAdapter,
        history: historyAdapter,
        webSocketFactory: factory,
      })
      clientRef.current = next
      unsubscribe = next.subscribe((snapshot) =>
        setConnection({ client: next, chatList, snapshot }),
      )
      next.start()
    }, 0)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      unsubscribe?.()
      const current = clientRef.current
      if (current) {
        current.stop()
        clientRef.current = null
        mockServerRef.current = null
      }
      setConnection(null)
    }
    // accessToken намеренно только на старте сессии пользователя
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recreate on identity, not refresh
  }, [
    authAdapter,
    chatList,
    disableApiMockSocket,
    historyAdapter,
    isAuthenticated,
    user?.id,
    sounds,
    webSocketFactory,
  ])

  const active = connection?.chatList === chatList ? connection : null
  const client = active?.client ?? null
  const snapshot = active?.snapshot ?? idleSnapshot
  const value = useMemo(() => ({ client, snapshot, chatList }), [client, snapshot, chatList])

  return <WsContext.Provider value={value}>{children}</WsContext.Provider>
}
