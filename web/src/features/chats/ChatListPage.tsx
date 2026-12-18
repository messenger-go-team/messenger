import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { MessageCircle, Plus, Search } from 'lucide-react'
import { isAndroidTwa } from '@/android/twa'
import type { UserSummary } from '@/api/auth'
import { searchUsers } from '@/api/auth'
import { createPersonalChat, type ChatListItem } from '@/api/history'
import { AppNav } from '@/components/AppNav'
import { ListSkeleton } from '@/components/ListSkeleton'
import { WorkspacePlaceholder } from '@/components/ScreenPlaceholders'
import { RetryPanel } from '@/components/RetryPanel'
import { Button } from '@/components/ui/button'
import { CompactSearchInput } from '@/components/CompactSearchInput'
import { messagePreview } from '@/features/attachments/messagePreview'
import { useAuth } from '@/features/auth/useAuth'
import { subscribeToRemoteReads } from '@/features/chats/chatReadSync'
import { ChatThread } from '@/features/chats/ChatThread'
import { compactConnectionNoticeLabel } from '@/features/chats/connectionStatus'
import { formatChatListTime } from '@/features/chats/formatChatListTime'
import { peerMember } from '@/features/chats/peerUsername'
import { UserAvatar } from '@/features/avatar/UserAvatar'
import {
  isValidUserSearchPrefix,
  normalizeUserSearchInput,
  USER_SEARCH_HINT,
} from '@/features/chats/userSearchPrefix'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'
import type { createChatListReader } from '@/features/ws/chatListReader'
import { useWs } from '@/features/ws/useWs'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { useBrowserOnline } from '@/lib/useBrowserOnline'
import { cn } from '@/lib/utils'

const SEARCH_DEBOUNCE_MS = 300
const CHAT_LIST_LOAD_ERROR = 'Не удалось загрузить чаты. Повторите попытку.'
const PHONE_QUERY = `(width < ${BREAKPOINTS.tablet}px)`

function subscribeToPhoneViewport(listener: () => void) {
  const media = window.matchMedia?.(PHONE_QUERY)
  media?.addEventListener?.('change', listener)
  return () => media?.removeEventListener?.('change', listener)
}

function isPhoneViewport() {
  return window.matchMedia?.(PHONE_QUERY).matches ?? window.innerWidth < BREAKPOINTS.tablet
}

type ListStatus = 'loading' | 'ready' | 'error'
type SearchStatus = 'idle' | 'loading' | 'ready' | 'error' | 'invalid'

interface ListLoad {
  reader: ReturnType<typeof createChatListReader>
  token: string
  running: boolean
  queued: boolean
  revision: number
}

/** Сохраняет только peerUsername из state навигации (без одноразового focusMessageId). */
function peerStateFrom(state: unknown): { peerUsername: string } | null {
  if (
    typeof state === 'object' &&
    state !== null &&
    'peerUsername' in state &&
    typeof state.peerUsername === 'string'
  ) {
    return { peerUsername: state.peerUsername }
  }
  return null
}

/** Главный экран списка чатов и поиска пользователей (#43). */
export function ChatListPage() {
  const { user, accessToken, coordinatorEpoch, logout } = useAuth()
  const { client, snapshot, chatList } = useWs()
  const { liveMessageVersion, recoveryVersion } = snapshot
  const { chatId } = useParams()
  const online = useBrowserOnline()
  const compactWeb = !isAndroidTwa()
  const phone = useSyncExternalStore(subscribeToPhoneViewport, isPhoneViewport, () => false)
  const mobileConnectionLabel =
    !chatId && compactWeb ? compactConnectionNoticeLabel(snapshot.transport, online) : null
  // HTTP search still works during socket recovery; hide it only when the device is offline.
  // Keep the search draft so it is available again when the device reconnects.
  const hidePhoneSearch = !online && !chatId && compactWeb && phone
  const location = useLocation()
  const navigate = useNavigate()
  const searchId = useId()
  const mountedRef = useRef(true)

  const [chats, setChats] = useState<ChatListItem[]>([])
  const [listStatus, setListStatus] = useState<ListStatus>('loading')
  const [listError, setListError] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [searchResults, setSearchResults] = useState<UserSummary[]>([])
  const [searchResultsPrefix, setSearchResultsPrefix] = useState<string | null>(null)
  const [searchFetchStatus, setSearchFetchStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  )
  const [searchError, setSearchError] = useState<string | null>(null)
  const [creatingUserId, setCreatingUserId] = useState<string | null>(null)
  const [openError, setOpenError] = useState<{ target: UserSummary; message: string } | null>(null)
  const searchRequestRef = useRef(0)
  const openRequestRef = useRef(0)
  const listLoadRef = useRef<ListLoad | null>(null)
  const signalsRef = useRef({ client, liveMessageVersion: 0, recoveryVersion: 0 })
  const ownReadSeqsRef = useRef(new Map<string, number>())
  const locationKeyRef = useRef(location.key)

  useLayoutEffect(() => {
    locationKeyRef.current = location.key
  }, [location.key])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      openRequestRef.current += 1
      searchRequestRef.current += 1
    }
  }, [])

  const refreshChats = useCallback(
    async (reuse = false, afterMutation = false) => {
      const load = listLoadRef.current
      if (!load || load.reader !== chatList) return
      if (afterMutation) {
        // An earlier GET may contain data from before POST /read or chat creation.
        load.revision += 1
        chatList.invalidate()
      }
      if (load.running) {
        load.queued = true
        return
      }

      load.running = true
      let reuseResponse = reuse
      do {
        load.queued = false
        const revision = load.revision
        try {
          const response = await chatList.load(load.token, reuseResponse)
          if (listLoadRef.current !== load) return
          // Live events queue a refresh while this successful result is still useful.
          if (load.revision === revision) {
            setChats(response.chats)
            setListStatus('ready')
            setListError(null)
          }
        } catch (error) {
          if (listLoadRef.current !== load) return
          if (load.revision === revision) {
            setListError(loadErrorMessage(error, CHAT_LIST_LOAD_ERROR))
            setListStatus((status) => (status === 'ready' ? 'ready' : 'error'))
          }
        }
        reuseResponse = false
      } while (load.queued)
      load.running = false
    },
    [chatList],
  )

  const reloadChats = useCallback(() => void refreshChats(), [refreshChats])
  const reloadAfterMutation = useCallback(() => void refreshChats(false, true), [refreshChats])

  const userId = user?.id
  useEffect(() => {
    if (userId) return subscribeToRemoteReads(userId, coordinatorEpoch ?? 0, reloadAfterMutation)
  }, [coordinatorEpoch, reloadAfterMutation, userId])

  useEffect(() => {
    if (!accessToken) return
    listLoadRef.current = {
      reader: chatList,
      token: accessToken,
      running: false,
      queued: false,
      revision: 0,
    }
    const timer = window.setTimeout(() => void refreshChats(), 0)
    return () => {
      window.clearTimeout(timer)
      listLoadRef.current = null
    }
  }, [accessToken, chatList, refreshChats])

  useEffect(() => {
    const previous = signalsRef.current
    signalsRef.current = { client, liveMessageVersion, recoveryVersion }
    if (!client) return
    const sameClient = previous.client === client
    const receivedLive = liveMessageVersion > (sameClient ? previous.liveMessageVersion : 0)
    const recovered = recoveryVersion > (sameClient ? previous.recoveryVersion : 0)
    if (receivedLive || recovered) {
      // Reuse the list fetched by successful History catch-up, even if its message page was empty.
      void refreshChats(!receivedLive)
    }
  }, [client, liveMessageVersion, recoveryVersion, refreshChats])

  useEffect(() => {
    if (!user) return
    let readAdvanced = false
    for (const receipt of snapshot.receipts ?? []) {
      if (receipt.userId !== user.id) continue
      const previous = ownReadSeqsRef.current.get(receipt.chatId) ?? 0
      if (receipt.readSeq > previous) {
        ownReadSeqsRef.current.set(receipt.chatId, receipt.readSeq)
        readAdvanced = true
      }
    }
    if (readAdvanced) reloadAfterMutation()
  }, [reloadAfterMutation, snapshot.receipts, user])

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) reloadChats()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(() => {
      if (!document.hidden) reloadChats()
    }, 30_000)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.clearInterval(timer)
    }
  }, [reloadChats])

  const searchPrefix = normalizeUserSearchInput(query)
  const searching = !hidePhoneSearch && searchPrefix.length > 0
  const searchInvalid = searching && !isValidUserSearchPrefix(searchPrefix)

  useEffect(() => {
    if (!searching || searchInvalid) {
      searchRequestRef.current += 1
      return
    }
    if (!accessToken || !user) return

    const requestId = ++searchRequestRef.current
    const prefixForRequest = searchPrefix
    const timer = window.setTimeout(() => {
      void (async () => {
        setSearchFetchStatus('loading')
        setSearchError(null)
        try {
          const response = await searchUsers(prefixForRequest, accessToken)
          if (requestId !== searchRequestRef.current) return
          setSearchResults(response.users.filter((item) => item.id !== user.id))
          setSearchResultsPrefix(prefixForRequest)
          setSearchFetchStatus('ready')
        } catch {
          if (requestId !== searchRequestRef.current) return
          setSearchResults([])
          setSearchResultsPrefix(prefixForRequest)
          setSearchFetchStatus('error')
          setSearchError('Не удалось найти пользователей. Повторите попытку.')
        }
      })()
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
    }
  }, [accessToken, searchInvalid, searchPrefix, searching, user])

  const resultsMatchCurrentPrefix = searchResultsPrefix === searchPrefix
  const searchStatus: SearchStatus = !searching
    ? 'idle'
    : searchInvalid
      ? 'invalid'
      : !resultsMatchCurrentPrefix
        ? 'loading'
        : searchFetchStatus
  const visibleSearchResults = resultsMatchCurrentPrefix ? searchResults : []

  async function openChatWithUser(target: UserSummary) {
    if (!accessToken || creatingUserId !== null) return
    const requestId = ++openRequestRef.current
    const startedAtLocationKey = locationKeyRef.current
    setCreatingUserId(target.id)
    setOpenError(null)
    setSearchError(null)
    try {
      const chat = await createPersonalChat(target.id, accessToken)
      if (requestId !== openRequestRef.current || !mountedRef.current) return
      reloadAfterMutation()
      if (locationKeyRef.current !== startedAtLocationKey) return
      setQuery('')
      navigate(`/chats/${chat.id}`, { state: { peerUsername: target.username } })
    } catch {
      if (requestId !== openRequestRef.current || !mountedRef.current) return
      setOpenError({
        target,
        message: 'Не удалось открыть чат. Повторите попытку.',
      })
    } finally {
      if (requestId === openRequestRef.current) {
        setCreatingUserId(null)
      }
    }
  }

  function focusSearch(event?: FormEvent) {
    event?.preventDefault()
    document.getElementById(searchId)?.focus()
  }

  function retrySearch() {
    if (!searching || searchInvalid) return
    searchRequestRef.current += 1
    setSearchResultsPrefix(null)
    setSearchFetchStatus('loading')
    setSearchError(null)
    // Триггерим эффект повторным «сдвигом» через смену nonce в prefix-зависимом ключе:
    setQuery((value) => value)
    void (async () => {
      if (!accessToken || !user) return
      const requestId = ++searchRequestRef.current
      const prefixForRequest = searchPrefix
      try {
        const response = await searchUsers(prefixForRequest, accessToken)
        if (requestId !== searchRequestRef.current) return
        setSearchResults(response.users.filter((item) => item.id !== user.id))
        setSearchResultsPrefix(prefixForRequest)
        setSearchFetchStatus('ready')
      } catch {
        if (requestId !== searchRequestRef.current) return
        setSearchResults([])
        setSearchResultsPrefix(prefixForRequest)
        setSearchFetchStatus('error')
        setSearchError('Не удалось найти пользователей. Повторите попытку.')
      }
    })()
  }

  /** focusMessageId одноразовый: после приёма ChatThread убираем его из history state. */
  const consumeFocusMessage = useCallback(() => {
    navigate(location.pathname, {
      replace: true,
      state: peerStateFrom(location.state),
    })
  }, [location.pathname, location.state, navigate])

  const peerFromState =
    typeof location.state === 'object' &&
    location.state !== null &&
    'peerUsername' in location.state &&
    typeof location.state.peerUsername === 'string'
      ? location.state.peerUsername
      : null
  const focusMessageId =
    typeof location.state === 'object' &&
    location.state !== null &&
    'focusMessageId' in location.state &&
    typeof location.state.focusMessageId === 'string'
      ? location.state.focusMessageId
      : null
  const selectedChat = chatId ? chats.find((chat) => chat.id === chatId) : undefined
  const selectedPeerMember =
    selectedChat && user ? peerMember(selectedChat.members, user.id) : undefined
  const selectedPeerId = selectedPeerMember?.id.toLowerCase()
  const selectedPeerAvatarVersion = selectedPeerMember?.avatar_version ?? null
  const showListPlaceholder = !searching && (listStatus === 'loading' || listStatus === 'error')
  const selectedPeer = chatId ? (selectedPeerMember?.username ?? null) || peerFromState : null

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      {/* Mobile/tablet: hide nav in thread (Figma full-bleed chat). Desktop keeps rail. */}
      <AppNav
        active="chats"
        onLogout={() => void logout()}
        className={cn('order-last md:order-first', chatId && 'max-lg:hidden')}
      />

      <aside
        className={cn(
          'relative z-10 min-h-0 min-w-0 flex-1 flex-col bg-card',
          // Tablet: full width after rail. Desktop: narrow list + split.
          'lg:max-w-[344px] lg:border-r lg:border-border',
          chatId ? 'hidden lg:flex' : 'flex',
        )}
      >
        <header
          data-slot="android-chatlist-header"
          // Figma Sidebar Header (mobile 496:84208 / tablet 537:109528): отступы 12/16 и 12/24,
          // строка заголовка 32, на планшете ещё 24 сверху у колонки.
          className={cn(
            'flex items-center justify-between gap-3 px-4 pt-3 pb-3 md:px-6 md:pt-9 lg:px-4 lg:pt-3',
            mobileConnectionLabel &&
              'max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:grid-rows-[24px_auto] max-md:gap-y-1',
          )}
        >
          <h1 className="self-center font-auth text-lg/6 font-semibold tracking-normal lg:mt-[5px] lg:self-start">
            Чаты
          </h1>
          {!hidePhoneSearch ? (
            <Button
              type="button"
              size="icon"
              // Figma 415:8511 — solid primary circle, white +
              className="size-8 rounded-full bg-primary bg-none from-transparent to-transparent text-white hover:opacity-90"
              aria-label="Новый чат"
              onClick={() => focusSearch()}
            >
              <Plus className="size-5" strokeWidth={2.5} />
            </Button>
          ) : null}
          {mobileConnectionLabel ? (
            <p
              className="col-start-1 row-start-2 text-sm/5 text-[#EF4444] md:hidden dark:text-red-400"
              data-slot="mobile-chat-offline-status"
              role="status"
            >
              {mobileConnectionLabel}
            </p>
          ) : null}
        </header>

        {!hidePhoneSearch ? (
          <div
            data-slot="android-section-search"
            className="flex w-full flex-col gap-1 self-stretch border-b border-border px-4 pb-4 md:px-6 lg:border-b-0 lg:px-4 lg:pb-3 lg:inset-shadow-[0_-1px_0_var(--border)]"
          >
            <label htmlFor={searchId} className="sr-only">
              Поиск по логину
            </label>
            {/* Figma Input: compact 44px; desktop keeps 312×40. */}
            <div
              className={cn(
                'relative h-10 w-full self-stretch lg:w-[312px]',
                compactWeb && 'max-lg:h-11',
              )}
            >
              <Search
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted-foreground',
                  compactWeb && 'max-lg:text-[#94A3B8]',
                  compactWeb && query && 'max-lg:hidden',
                )}
              />
              <CompactSearchInput
                compactWeb={compactWeb}
                id={searchId}
                role="searchbox"
                aria-label="Поиск по логину"
                placeholder="найти"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setOpenError(null)
                }}
                className={cn(
                  'h-10 min-h-9 w-full gap-2 rounded-[12px] border border-border bg-card py-2.5 pr-4 pl-10 transition-none',
                  'focus:border-[#94A3B8] focus:ring-0 focus-visible:border-[#94A3B8] focus-visible:ring-0 focus-visible:ring-offset-0',
                  compactWeb
                    ? 'lg:focus:not-placeholder-shown:border-[#38BDF8] lg:focus:not-placeholder-shown:inset-shadow-[0_0_0_0.5px_#38BDF8]'
                    : 'focus:not-placeholder-shown:border-[#38BDF8] focus:not-placeholder-shown:inset-shadow-[0_0_0_0.5px_#38BDF8]',
                )}
                autoComplete="off"
              />
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
          {searching ? (
            <SearchPanel
              status={searchStatus}
              results={visibleSearchResults}
              error={openError?.message ?? searchError}
              creatingUserId={creatingUserId}
              onRetry={() => {
                if (openError) {
                  void openChatWithUser(openError.target)
                  return
                }
                retrySearch()
              }}
              onWrite={openChatWithUser}
            />
          ) : (
            <ChatsPanel
              status={listStatus}
              chats={chats}
              error={listError}
              currentUserId={user?.id ?? ''}
              selectedChatId={chatId}
              onRetry={reloadChats}
              onFindPerson={hidePhoneSearch ? undefined : () => focusSearch()}
            />
          )}
        </div>
      </aside>

      <main
        className={cn(
          'min-h-0 min-w-0 flex-1 bg-background',
          // Empty «Выберите чат» only on desktop split (Figma tablet = list OR thread).
          chatId ? 'flex' : 'hidden items-center justify-center lg:flex',
        )}
      >
        {chatId ? (
          <ChatThread
            key={chatId}
            chatId={chatId}
            peerUsername={selectedPeer}
            peerId={selectedPeerId}
            peerAvatarVersion={selectedPeerAvatarVersion}
            backTo={location.state?.openedFromContacts === true ? 'contacts' : undefined}
            onReadCommitted={reloadAfterMutation}
            focusMessageId={focusMessageId}
            onFocusConsumed={consumeFocusMessage}
          />
        ) : showListPlaceholder ? (
          <WorkspacePlaceholder />
        ) : (
          <ChatNotSelectedPanel />
        )}
      </main>

      {!searching && listStatus === 'error' ? (
        <RetryPanel
          overlay
          className={chatId ? 'max-lg:hidden lg:left-12 lg:right-auto lg:w-[344px]' : undefined}
          message={listError ?? CHAT_LIST_LOAD_ERROR}
          compactConnectionHint={listError === null || listError === CHAT_LIST_LOAD_ERROR}
          onRetry={reloadChats}
        />
      ) : null}
    </div>
  )
}

function ChatsPanel({
  status,
  chats,
  error,
  currentUserId,
  selectedChatId,
  onRetry,
  onFindPerson,
}: {
  status: ListStatus
  chats: ChatListItem[]
  error: string | null
  currentUserId: string
  selectedChatId?: string
  onRetry: () => void
  onFindPerson?: () => void
}) {
  const compactWeb = !isAndroidTwa()
  const [pressedChatId, setPressedChatId] = useState<string | null>(null)
  if (status === 'loading' || status === 'error') {
    return (
      <ListSkeleton
        label="Загрузка чатов"
        compactLayout="section"
        desktopSecondRow={Boolean(selectedChatId)}
        decorative={status === 'error'}
      />
    )
  }

  const refreshErrorBanner = error ? (
    <div className="flex flex-col items-start gap-2 border-b border-border px-4 py-3" role="alert">
      <p className="text-sm text-destructive">{error}</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Повторить
      </Button>
    </div>
  ) : null

  if (chats.length === 0) {
    return (
      <div className="flex flex-col">
        {refreshErrorBanner}
        <div className="flex flex-col items-center gap-5 px-6 pt-4 text-center">
          <p className="text-base text-foreground">У вас нет чатов</p>
          {onFindPerson ? (
            <Button
              type="button"
              className="h-11 rounded-xl px-4 text-base lg:h-8"
              onClick={onFindPerson}
            >
              Найти человека
            </Button>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col">
      {refreshErrorBanner}
      <ul className="flex flex-col">
        {chats.map((chat) => {
          const peer = peerMember(chat.members, currentUserId)
          const name = peer?.username ?? 'Чат'
          const preview = chat.last_message ? messagePreview(chat.last_message) : 'Нет сообщений'
          const time = chat.last_message ? formatChatListTime(chat.last_message.created_at) : ''
          const selected = chat.id === selectedChatId

          return (
            <li
              key={chat.id}
              // Figma Separator h=0 между Chat Item — hairline на всю ширину
              className={cn(
                'border-b border-border last:border-b-0',
                compactWeb && 'max-lg:border-b-0',
              )}
            >
              <Link
                to={`/chats/${chat.id}`}
                aria-current={selected ? 'page' : undefined}
                onPointerDown={(event) => {
                  if (compactWeb && event.isPrimary && event.button === 0) setPressedChatId(chat.id)
                }}
                onPointerUp={() => setPressedChatId(null)}
                onPointerCancel={() => setPressedChatId(null)}
                onPointerLeave={() => setPressedChatId(null)}
                onClick={() => setPressedChatId(null)}
                className={cn(
                  // Figma Chat Item: 12/16 pad (tablet 12/24), gap 12, h 76; idle #FFF, hover #E2E8F0 (= --border)
                  'flex h-[76px] items-center gap-3 bg-card px-4 py-3 transition-colors hover:bg-border md:px-6 lg:px-4',
                  selected && 'bg-border hover:bg-border',
                  compactWeb &&
                    'max-lg:touch-manipulation max-lg:transition-none max-lg:inset-shadow-[0_-1px_0_var(--border)]',
                  compactWeb &&
                    pressedChatId === chat.id &&
                    'max-lg:bg-[#E2E8F0] max-lg:transition-none dark:max-lg:bg-border',
                )}
              >
                <UserAvatar
                  userId={peer?.id}
                  username={name}
                  avatarVersion={peer?.avatar_version}
                  size="md"
                  // Mobile/tablet Avatar md 36 (Figma 180:55618 / 492:57823)
                  className="max-lg:size-9"
                />
                {/* Mobile/tablet: имя 18/24, время 14/20, превью 16/24, шаг строк 4 */}
                <div className="min-w-0 flex-1 max-lg:flex max-lg:flex-col max-lg:gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold max-lg:text-lg/6">{name}</span>
                    {time ? (
                      <span
                        className={cn(
                          'shrink-0 text-[11px] text-muted-foreground max-lg:text-sm',
                          compactWeb && 'max-lg:text-[#94A3B8]',
                        )}
                      >
                        {time}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm text-muted-foreground max-lg:text-base">
                      {preview}
                    </span>
                    {chat.unread_count > 0 ? (
                      <span
                        className={cn(
                          'inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[11px] font-medium text-white',
                          compactWeb && 'max-lg:h-[22px] max-lg:min-w-[22px] max-lg:text-[#0F172A]',
                        )}
                        aria-label={
                          chat.unread_count > 99 && compactWeb
                            ? `Непрочитанных: ${chat.unread_count}`
                            : undefined
                        }
                      >
                        {chat.unread_count > 99 && compactWeb ? (
                          <>
                            <span className="lg:hidden">99+</span>
                            <span className="max-lg:hidden">{chat.unread_count}</span>
                          </>
                        ) : (
                          chat.unread_count
                        )}
                      </span>
                    ) : null}
                  </div>
                </div>
              </Link>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function SearchPanel({
  status,
  results,
  error,
  creatingUserId,
  onRetry,
  onWrite,
}: {
  status: SearchStatus
  results: UserSummary[]
  error: string | null
  creatingUserId: string | null
  onRetry: () => void
  onWrite: (user: UserSummary) => void
}) {
  if (status === 'invalid') {
    return <p className="px-4 py-6 text-sm text-muted-foreground">{USER_SEARCH_HINT}</p>
  }

  if (status === 'loading' || status === 'idle') {
    return <p className="px-4 py-6 text-sm text-muted-foreground">Ищем пользователей…</p>
  }

  if (status === 'error') {
    return (
      <div className="flex flex-col items-start gap-3 px-4 py-6" role="alert">
        <p className="text-sm text-destructive">{error}</p>
        <Button type="button" variant="outline" onClick={onRetry}>
          Повторить
        </Button>
      </div>
    )
  }

  if (results.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
        <span
          aria-hidden
          className="inline-flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <Search className="size-5" />
        </span>
        <div className="space-y-1">
          <p className="text-base font-semibold text-foreground">Никого не нашли</p>
          <p className="text-sm text-muted-foreground">
            Проверьте логин: только латиница, цифры и _ , от 3 символов.
          </p>
        </div>
      </div>
    )
  }

  const compactWeb = !isAndroidTwa()
  const opening = creatingUserId !== null

  return (
    <div className="flex flex-col">
      {error ? (
        <div
          className="flex flex-col items-start gap-3 border-b border-border px-4 py-4"
          role="alert"
        >
          <p className="text-sm text-destructive">{error}</p>
          <Button type="button" variant="outline" onClick={onRetry}>
            Повторить
          </Button>
        </div>
      ) : null}
      <p
        className={cn(
          'px-4 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase',
          compactWeb && 'max-lg:hidden',
        )}
      >
        Люди
      </p>
      <ul className="flex flex-col">
        {results.map((item) => (
          <li key={item.id} className="border-b border-border">
            <div
              className={cn(
                'flex items-center gap-3 px-4 py-3',
                compactWeb && 'max-lg:h-[75px] md:max-lg:px-6',
              )}
            >
              <UserAvatar
                userId={item.id}
                username={item.username}
                avatarVersion={item.avatar_version}
                size="md"
                className={compactWeb ? 'max-lg:size-9' : undefined}
              />
              <div className="min-w-0 flex-1">
                <p className={cn('truncate font-semibold', compactWeb && 'max-lg:text-lg/6')}>
                  {item.username}
                </p>
                <p
                  className={cn(
                    'truncate text-xs text-muted-foreground',
                    compactWeb && 'max-lg:hidden',
                  )}
                >
                  @{item.username}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                className={cn(
                  'lg:min-w-[86px] lg:border-primary lg:bg-card lg:bg-none lg:px-2 lg:font-normal lg:text-primary lg:hover:bg-accent lg:hover:opacity-100',
                  compactWeb &&
                    'max-lg:h-11 max-lg:w-[98px] max-lg:border-primary max-lg:bg-card max-lg:bg-none max-lg:px-2 max-lg:text-primary max-lg:hover:bg-accent max-lg:hover:opacity-100',
                )}
                disabled={opening}
                aria-label={`Написать ${item.username}`}
                onClick={() => void onWrite(item)}
              >
                {creatingUserId === item.id ? 'Открываем…' : 'Написать'}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ChatNotSelectedPanel() {
  return (
    <div className="flex max-w-md flex-col items-center gap-4 px-8 text-center">
      <span
        aria-hidden
        className="inline-flex size-16 items-center justify-center rounded-full bg-muted text-muted-foreground"
      >
        <MessageCircle className="size-8" />
      </span>
      <div className="space-y-2">
        <h2 className="text-lg font-semibold tracking-tight">Выберите чат</h2>
        <p className="text-sm text-muted-foreground">
          Откройте диалог слева или найдите человека по логину, чтобы начать переписку.
        </p>
      </div>
    </div>
  )
}
