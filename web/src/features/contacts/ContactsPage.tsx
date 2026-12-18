import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { CircleAlert, LoaderCircle, Plus, Search, SearchX, Users } from 'lucide-react'
import { addContact, getContacts, removeContact, searchUsers, type UserSummary } from '@/api/auth'
import { isAndroidTwa } from '@/android/twa'
import { ApiError } from '@/api/client'
import { createPersonalChat } from '@/api/history'
import { markUnauthorizedRequest } from '@/api/unauthorized'
import contactTrashIcon from '@/assets/contact-trash.svg'
import { AppNav } from '@/components/AppNav'
import { ListSkeleton } from '@/components/ListSkeleton'
import { WorkspacePlaceholder } from '@/components/ScreenPlaceholders'
import { RetryPanel } from '@/components/RetryPanel'
import { Button } from '@/components/ui/button'
import { CompactSearchInput } from '@/components/CompactSearchInput'
import { isCoordinatorEpochCurrent, recoverAuthSession } from '@/features/auth/recoverAuthSession'
import { useAuth } from '@/features/auth/useAuth'
import { UserAvatar } from '@/features/avatar/UserAvatar'
import {
  isValidUserSearchPrefix,
  normalizeUserSearchInput,
  USER_SEARCH_HINT,
} from '@/features/chats/userSearchPrefix'
import { ChatThread } from '@/features/chats/ChatThread'
import { WsContext } from '@/features/ws/ws-context'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'
import { cn } from '@/lib/utils'

const SEARCH_DEBOUNCE_MS = 300

type ListStatus = 'loading' | 'ready' | 'error'
type ActionKind = 'write' | 'toggle'

type PendingAction = {
  kind: ActionKind
  target: UserSummary
  isContact: boolean
}

/** Экран контактов (#70): список, empty, локальный фильтр + глобальный поиск. */
export function ContactsPage() {
  const { user, accessToken, logout, coordinatorEpoch } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const ws = useContext(WsContext)
  const contactChat = (
    location.state as {
      contactChat?: {
        chatId: string
        peerUsername: string
        ownerId: string
        contactId: string
        peerAvatarVersion?: string | null
      }
    } | null
  )?.contactChat
  const selectedChat = user && contactChat?.ownerId === user.id ? contactChat : undefined
  const searchId = useId()
  const mountedRef = useRef(true)
  const listRequestRef = useRef(0)
  const searchRequestRef = useRef(0)

  const [contacts, setContacts] = useState<UserSummary[]>([])
  const [listStatus, setListStatus] = useState<ListStatus>('loading')
  const [listError, setListError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const selectedContact = selectedChat
    ? contacts.find((contact) => contact.id.toLowerCase() === selectedChat.contactId.toLowerCase())
    : undefined
  const selectedPeerAvatarVersion = selectedContact
    ? (selectedContact.avatar_version ?? null)
    : (selectedChat?.peerAvatarVersion ?? null)

  const [query, setQuery] = useState('')
  const [globalResults, setGlobalResults] = useState<UserSummary[]>([])
  const [globalPrefix, setGlobalPrefix] = useState<string | null>(null)
  const [globalStatus, setGlobalStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [searchRetryKey, setSearchRetryKey] = useState(0)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      listRequestRef.current += 1
      searchRequestRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (!accessToken) return
    const requestId = ++listRequestRef.current
    const timer = window.setTimeout(() => {
      void (async () => {
        // Уже готовый список не прячем на время обновления — иначе мигает empty/error.
        setListStatus((status) => (status === 'ready' ? 'ready' : 'loading'))
        setListError(null)
        try {
          const response = await getContacts(accessToken)
          if (!mountedRef.current || requestId !== listRequestRef.current) return
          setContacts(response.contacts)
          setListStatus('ready')
          setListError(null)
        } catch (error) {
          if (!mountedRef.current || requestId !== listRequestRef.current) return
          setListStatus((status) => (status === 'ready' ? 'ready' : 'error'))
          setListError(
            error instanceof ApiError && error.status === 503
              ? 'Сервис временно недоступен. Повторите попытку.'
              : loadErrorMessage(error, 'Не удалось загрузить контакты. Повторите попытку.'),
          )
        }
      })()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [accessToken, reloadKey])

  const prefix = normalizeUserSearchInput(query)
  const searching = prefix.length > 0
  const searchInvalid = searching && !isValidUserSearchPrefix(prefix)

  useEffect(() => {
    if (!searching || searchInvalid || !accessToken || !user) {
      searchRequestRef.current += 1
      const clearTimer = window.setTimeout(() => {
        setGlobalResults([])
        setGlobalPrefix(null)
        setGlobalStatus('idle')
      }, 0)
      return () => window.clearTimeout(clearTimer)
    }

    const requestId = ++searchRequestRef.current
    const prefixForRequest = prefix
    const timer = window.setTimeout(() => {
      void (async () => {
        setGlobalStatus('loading')
        try {
          const response = await searchUsers(prefixForRequest, accessToken)
          if (requestId !== searchRequestRef.current) return
          setGlobalResults(response.users.filter((item) => item.id !== user.id))
          setGlobalPrefix(prefixForRequest)
          setGlobalStatus('ready')
        } catch {
          if (requestId !== searchRequestRef.current) return
          setGlobalResults([])
          setGlobalPrefix(prefixForRequest)
          setGlobalStatus('error')
        }
      })()
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [accessToken, prefix, searchInvalid, searching, searchRetryKey, user])

  const contactIds = new Set(contacts.map((item) => item.id))
  const filteredContacts = searching
    ? contacts.filter((item) => item.username.toLowerCase().includes(prefix.toLowerCase()))
    : contacts
  // Пока префикс не совпал с последним ответом — не показываем empty/error прошлого запроса.
  const searchMatchesCurrent = globalPrefix === prefix
  const globalVisible =
    searchMatchesCurrent && globalStatus === 'ready'
      ? globalResults.filter((item) => !contactIds.has(item.id))
      : []

  const runAction = useCallback(
    async (action: PendingAction) => {
      if (!accessToken || busyId) return
      // Токен и эпоха приходят из AuthContext одной парой — это сессия исходного запроса.
      const requestToken = accessToken
      const requestEpoch = coordinatorEpoch
      // Один владелец 401 для исходного запроса и его повтора.
      const unauthorizedHandling = requestEpoch === null ? 'global' : 'caller'
      setBusyId(action.target.id)
      setActionError(null)
      setPendingAction(action)

      const perform = async (token: string) => {
        if (action.kind === 'write') {
          const chat = await createPersonalChat(action.target.id, token, unauthorizedHandling)
          if (!mountedRef.current) return
          setPendingAction(null)
          if (user && window.innerWidth >= BREAKPOINTS.desktop) {
            navigate('/contacts', {
              state: {
                contactChat: {
                  chatId: chat.id,
                  peerUsername: action.target.username,
                  ownerId: user.id,
                  contactId: action.target.id,
                  peerAvatarVersion: action.target.avatar_version ?? null,
                },
              },
            })
          } else {
            navigate(`/chats/${chat.id}`, {
              state: { peerUsername: action.target.username, openedFromContacts: true },
            })
          }
          return
        }
        if (action.isContact) await removeContact(action.target.id, token, unauthorizedHandling)
        else await addContact(action.target.id, token, unauthorizedHandling)
        if (!mountedRef.current) return
        setPendingAction(null)
        setReloadKey((value) => value + 1)
      }

      const requestMark = markUnauthorizedRequest()
      try {
        await perform(requestToken)
      } catch (error) {
        if (!mountedRef.current) return
        // CONTACT-13 (#183): 401 → refresh той же сессии и не больше одного повтора.
        if (error instanceof ApiError && error.status === 401 && requestEpoch !== null) {
          try {
            const session = await recoverAuthSession({
              coordinatorEpoch: requestEpoch,
              rejectedAccessToken: requestToken,
              requestMark,
            })
            if (!mountedRef.current) return
            // Между refresh и повтором соседняя вкладка могла войти под другим аккаунтом.
            if (isCoordinatorEpochCurrent(requestEpoch)) {
              await perform(session.access_token)
              return
            }
          } catch {
            // fall through to action error
          }
        }
        if (!mountedRef.current) return
        setActionError(
          action.kind === 'write'
            ? 'Не удалось начать чат. Повторите попытку.'
            : 'Не удалось обновить контакт. Повторите попытку.',
        )
      } finally {
        if (mountedRef.current) setBusyId(null)
      }
    },
    [accessToken, busyId, coordinatorEpoch, navigate, user],
  )

  const openChat = useCallback(
    (target: UserSummary) => {
      void runAction({ kind: 'write', target, isContact: false })
    },
    [runAction],
  )

  const toggleContact = useCallback(
    (target: UserSummary, isContact: boolean) => {
      void runAction({ kind: 'toggle', target, isContact })
    },
    [runAction],
  )

  const androidPilot = isAndroidTwa()
  const compactWeb = !androidPilot
  const showListRetry = Boolean(listError)
  const showListPlaceholder = contacts.length === 0 && (listStatus === 'loading' || showListRetry)
  const showGlobalEmpty =
    searching &&
    !searchInvalid &&
    searchMatchesCurrent &&
    globalStatus === 'ready' &&
    globalVisible.length === 0 &&
    filteredContacts.length === 0
  const showGlobalError =
    searching && !searchInvalid && searchMatchesCurrent && globalStatus === 'error'
  const showGlobalLoading =
    searching &&
    !searchInvalid &&
    (!searchMatchesCurrent || globalStatus === 'loading' || globalStatus === 'idle')

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      <AppNav
        active="contacts"
        onLogout={() => void logout()}
        className={cn('order-last md:order-first', selectedChat && 'max-lg:hidden')}
      />

      <section
        className={cn(
          'flex min-h-0 min-w-0 flex-1 flex-col bg-card lg:w-[344px] lg:flex-none lg:border-r lg:border-border',
          selectedChat && 'max-lg:hidden',
        )}
      >
        <header
          data-slot="android-contacts-header"
          // Figma Sidebar Header (mobile 496:84254 / tablet 537:109427): заголовок 18/24 в строке 32
          className="flex h-14 shrink-0 items-start justify-between gap-3 px-4 pt-4 md:h-20 md:px-6 md:pt-9 lg:h-14 lg:px-4 lg:pt-[17px]"
        >
          <h1 className="font-auth text-lg/6 font-semibold tracking-normal">Контакты</h1>
          {/* Figma Sidebar Header (mobile 496:84254 / tablet 537:109427): «+» 32 справа, как в «Чатах» — фокус на поиск */}
          <Button
            type="button"
            size="icon"
            className="size-8 shrink-0 rounded-full bg-primary bg-none from-transparent to-transparent text-white hover:opacity-90 lg:hidden"
            aria-label="Найти человека"
            onClick={() => document.getElementById(searchId)?.focus()}
          >
            <Plus className="size-5" strokeWidth={2.5} />
          </Button>
        </header>

        <div
          data-slot="android-section-search"
          className="border-b border-border px-4 pb-4 md:px-6 lg:px-4 lg:pb-3"
        >
          <label htmlFor={searchId} className="sr-only">
            Поиск контактов и людей
          </label>
          <div className={cn('relative h-10 w-full lg:w-[312px]', compactWeb && 'max-lg:h-11')}>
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
              aria-label="Поиск контактов и людей"
              placeholder="найти"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className={cn(
                'h-10 min-h-9 w-full gap-2 rounded-[12px] border border-border bg-card py-2.5 pr-4 pl-10 transition-none',
                'focus:border-[#94A3B8] focus:ring-0 focus-visible:border-[#94A3B8] focus-visible:ring-0 focus-visible:ring-offset-0',
              )}
              autoComplete="off"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
          {searchInvalid ? (
            <p
              className={cn(
                'px-4 py-6 text-sm text-muted-foreground',
                compactWeb && 'max-lg:hidden',
              )}
            >
              {USER_SEARCH_HINT}
            </p>
          ) : null}

          {showListPlaceholder ? (
            <ListSkeleton
              compactLayout="section"
              label="Загрузка контактов"
              decorative={showListRetry}
            />
          ) : null}

          {listStatus === 'ready' && !searching && contacts.length === 0 && !listError ? (
            <>
              {compactWeb ? (
                <p className="px-4 pt-3 text-left text-sm/5 text-muted-foreground md:px-6 lg:hidden">
                  Контактов пока нет. Найдите человека по имени пользователя
                </p>
              ) : null}
              <div
                className={cn(
                  'flex flex-col items-center gap-4 px-6 py-12 text-center',
                  compactWeb && 'max-lg:hidden',
                )}
              >
                <span
                  aria-hidden
                  className="inline-flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground"
                >
                  <Users className="size-7" />
                </span>
                <div className="space-y-1">
                  <p className="text-base font-semibold">Пока нет контактов</p>
                  <p className="text-sm text-muted-foreground">
                    Найдите человека по логину и добавьте в контакты или сразу напишите.
                  </p>
                </div>
              </div>
            </>
          ) : null}

          {filteredContacts.length > 0 ? (
            <div>
              {/* #276 (решение Den 16.12): подпись «Мои контакты» только на десктопе */}
              <h2 className="px-4 pt-2 pb-1 text-sm font-medium text-muted-foreground max-lg:hidden">
                Мои контакты
              </h2>
              <ul>
                {filteredContacts.map((item) => (
                  <ContactRow
                    key={item.id}
                    user={item}
                    selected={selectedChat?.contactId === item.id}
                    isContact
                    busy={busyId === item.id}
                    writePending={busyId === item.id && pendingAction?.kind === 'write'}
                    disabled={busyId !== null}
                    onWrite={() => openChat(item)}
                    onToggle={() => toggleContact(item, true)}
                  />
                ))}
              </ul>
            </div>
          ) : null}

          {searching && (!searchInvalid || compactWeb) ? (
            <div className={searchInvalid ? 'lg:hidden' : undefined}>
              {/* Figma label 537:109430: 14/20 Medium, отступы 12/24 (mobile 12/16) */}
              <p className="px-4 pt-3 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase max-lg:py-3 max-lg:text-sm max-lg:tracking-normal max-lg:normal-case md:px-6 lg:px-4">
                Найдено
              </p>
              {searchInvalid ? (
                <p className="flex items-center gap-2 px-4 py-4 text-sm/5 text-foreground md:px-6">
                  <CircleAlert aria-hidden className="size-5 shrink-0 text-[#EF4444]" />
                  Используйте латиницу, цифры и _ (до 32 символов)
                </p>
              ) : null}
              {showGlobalLoading ? (
                <p className="px-4 py-4 text-sm text-muted-foreground">Ищем пользователей…</p>
              ) : null}
              {showGlobalError ? (
                <div
                  className={cn(
                    'flex flex-col items-start gap-2 px-4 py-4',
                    compactWeb && 'max-lg:items-center max-lg:gap-4 max-lg:text-center',
                  )}
                  role="alert"
                >
                  <p
                    className={cn(
                      'text-sm text-destructive',
                      compactWeb &&
                        'max-lg:flex max-lg:items-center max-lg:gap-2 max-lg:text-foreground',
                    )}
                  >
                    {compactWeb ? (
                      <span className="inline-flex items-center gap-2 lg:hidden">
                        <CircleAlert aria-hidden className="size-5 shrink-0 text-[#EF4444]" />
                        Не удалось выполнить поиск
                      </span>
                    ) : null}
                    <span className={compactWeb ? 'max-lg:hidden' : undefined}>
                      Не удалось найти пользователей
                    </span>
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label="Повторить поиск"
                    className={
                      compactWeb
                        ? 'max-lg:h-11 max-lg:w-[116px] max-lg:border-transparent max-lg:bg-gradient-to-b max-lg:from-[var(--brand-button-from)] max-lg:to-[var(--brand-button-to)] max-lg:text-primary-foreground'
                        : undefined
                    }
                    onClick={() => setSearchRetryKey((value) => value + 1)}
                  >
                    {compactWeb ? (
                      <>
                        <span className="lg:hidden">Повторить</span>
                        <span className="max-lg:hidden">Повторить поиск</span>
                      </>
                    ) : (
                      'Повторить поиск'
                    )}
                  </Button>
                </div>
              ) : null}
              {showGlobalEmpty ? (
                <p
                  className={cn(
                    'px-4 py-6 text-sm text-muted-foreground',
                    compactWeb &&
                      'max-lg:flex max-lg:items-center max-lg:gap-2 max-lg:text-foreground md:max-lg:px-6',
                  )}
                >
                  {compactWeb ? (
                    <SearchX aria-hidden className="size-5 shrink-0 text-[#94A3B8] lg:hidden" />
                  ) : null}
                  Никого не нашли
                </p>
              ) : null}
              <ul>
                {globalVisible.map((item) => (
                  <ContactRow
                    key={item.id}
                    user={item}
                    selected={selectedChat?.contactId === item.id}
                    isContact={false}
                    busy={busyId === item.id}
                    writePending={busyId === item.id && pendingAction?.kind === 'write'}
                    disabled={busyId !== null}
                    onWrite={() => openChat(item)}
                    onToggle={() => toggleContact(item, false)}
                  />
                ))}
              </ul>
            </div>
          ) : null}

          {showListRetry && contacts.length > 0 ? (
            <div className="border-t border-border px-4 py-3" role="alert">
              <p className="text-sm text-destructive">{listError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => setReloadKey((v) => v + 1)}
              >
                Повторить
              </Button>
            </div>
          ) : null}

          {actionError && pendingAction ? (
            <div className="border-t border-border px-4 py-3" role="alert">
              <p className="text-sm text-destructive">{actionError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                disabled={busyId !== null}
                onClick={() => void runAction(pendingAction)}
              >
                Повторить действие
              </Button>
            </div>
          ) : null}
        </div>
      </section>

      <main
        className={cn(
          'min-h-0 min-w-0 flex-1 bg-muted/20 lg:bg-background',
          selectedChat ? 'flex' : 'hidden items-center justify-center lg:flex',
        )}
      >
        {selectedChat ? (
          <ChatThread
            key={selectedChat.chatId}
            chatId={selectedChat.chatId}
            peerUsername={selectedChat.peerUsername}
            peerId={selectedChat.contactId.toLowerCase()}
            peerAvatarVersion={selectedPeerAvatarVersion}
            backTo="contacts"
            onReadCommitted={ws?.chatList.invalidate}
          />
        ) : showListPlaceholder ? (
          <WorkspacePlaceholder />
        ) : (
          <p className="max-w-sm px-6 text-center text-sm text-muted-foreground">
            Выберите контакт или найдите человека, чтобы начать переписку
          </p>
        )}
      </main>

      {listError && showListPlaceholder ? (
        <RetryPanel
          overlay
          className={cn(
            selectedChat
              ? 'max-lg:hidden lg:left-12 lg:right-auto lg:w-[344px]'
              : androidPilot
                ? 'max-md:bottom-[72px] max-md:z-[31] max-md:items-end-safe max-md:overflow-y-auto'
                : [
                    'max-lg:items-center-safe max-lg:overflow-y-auto max-lg:py-2 max-md:z-[31]',
                    // Center in the full app viewport, except when the keyboard or landscape
                    // leaves too little room to keep the retry button above the bottom tabs.
                    'max-md:bottom-[clamp(0px,calc(420px-100%),72px)]',
                  ],
          )}
          message={listError}
          onRetry={() => setReloadKey((value) => value + 1)}
        />
      ) : null}
    </div>
  )
}

function ContactRow({
  user,
  selected,
  isContact,
  busy,
  writePending,
  disabled,
  onWrite,
  onToggle,
}: {
  user: UserSummary
  selected: boolean
  isContact: boolean
  busy: boolean
  writePending: boolean
  disabled: boolean
  onWrite: () => void
  onToggle: () => void
}) {
  const compactWeb = !isAndroidTwa()
  const openingChat = writePending && compactWeb
  const adding = !isContact && busy && !writePending
  const compactExternal = compactWeb && !isContact
  const toggleIcon = isContact ? (
    <img src={contactTrashIcon} alt="" className="size-8" />
  ) : (
    <Plus aria-hidden="true" className="size-4" />
  )
  return (
    <li
      className={cn(
        'border-b border-border',
        selected && 'bg-muted',
        openingChat && 'max-lg:bg-[#E2E8F0] dark:max-lg:bg-muted',
      )}
      aria-current={selected ? 'true' : undefined}
    >
      {/* Figma Contact Item mobile 466:51255 / tablet 492:57672: h 76, отступы 16/16 и 16/24, аватар 36 */}
      <div className="flex items-center gap-3 px-4 py-4 md:px-6 lg:px-4 lg:py-3">
        <UserAvatar
          userId={user.id}
          username={user.username}
          avatarVersion={user.avatar_version}
          size="md"
          className="max-lg:size-9"
          compactContactFallback={compactWeb}
        />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold max-lg:text-lg/6">{user.username}</p>
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className={cn(
            isContact
              ? 'max-lg:size-11'
              : 'rounded-full max-lg:size-11 border-0 bg-primary text-white hover:bg-primary/90 hover:text-white dark:text-primary-foreground dark:hover:bg-primary/90 dark:hover:text-primary-foreground',
            compactExternal &&
              'max-lg:rounded-md max-lg:bg-transparent max-lg:hover:bg-transparent',
            (openingChat || (compactExternal && adding)) && 'max-lg:disabled:opacity-100',
          )}
          disabled={disabled}
          aria-busy={adding || undefined}
          aria-label={isContact ? `Удалить ${user.username}` : `Добавить ${user.username}`}
          onClick={onToggle}
        >
          {compactExternal ? (
            <>
              <span className="inline-flex size-8 items-center justify-center rounded-full bg-primary text-white lg:hidden">
                {adding ? (
                  <LoaderCircle
                    aria-hidden
                    className="size-4 animate-spin motion-reduce:animate-none"
                  />
                ) : (
                  toggleIcon
                )}
              </span>
              <span className="hidden lg:inline">{busy ? '…' : toggleIcon}</span>
            </>
          ) : openingChat ? (
            <>
              <span className="lg:hidden">{toggleIcon}</span>
              <span className="hidden lg:inline">…</span>
            </>
          ) : busy ? (
            '…'
          ) : (
            toggleIcon
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={cn(
            'h-11 rounded-[8px] px-4 lg:h-8 lg:min-w-[86px] lg:px-2',
            selected && 'border-transparent bg-[#acf0f2] text-slate-900 hover:bg-[#acf0f2]',
            openingChat &&
              'max-lg:w-[98px] max-lg:border-transparent max-lg:bg-[#B2E8EC] max-lg:text-[#38BDF8] max-lg:transition-none max-lg:disabled:opacity-100 dark:max-lg:text-slate-900',
          )}
          disabled={disabled}
          aria-busy={writePending || undefined}
          aria-label={`Написать ${user.username}`}
          onClick={onWrite}
        >
          {openingChat || (compactExternal && adding) ? (
            <>
              <span className="lg:hidden">Написать</span>
              <span className="hidden lg:inline">…</span>
            </>
          ) : busy ? (
            '…'
          ) : (
            'Написать'
          )}
        </Button>
      </div>
    </li>
  )
}
