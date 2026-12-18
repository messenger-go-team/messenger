import { isAndroidTwa } from '@/android/twa'
import { useTwaBack } from '@/android/useTwaBack'
import {
  useContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type UIEvent,
} from 'react'
import { SoundContext } from '@/features/notifications/sound-context'
import { Link } from 'react-router'
import {
  ArrowDown,
  ArrowLeft,
  Check,
  CheckCheck,
  ChevronLeft,
  CircleAlert,
  LoaderCircle,
  MessageCircle,
  RotateCcw,
  Search,
  ArrowUp,
} from 'lucide-react'
import { ApiError } from '@/api/client'
import {
  attachmentAcceptValue,
  formatAttachmentSize,
  type MessageAttachment,
} from '@/api/attachments'
import {
  getChatReceipts,
  getMessageContext,
  getMessageHistory,
  markChatRead,
  type Message,
} from '@/api/history'
import { ThreadPlaceholder } from '@/components/ScreenPlaceholders'
import { RetryPanel } from '@/components/RetryPanel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { AttachmentPicker } from '@/features/attachments/AttachmentPicker'
import { MessageAttachments } from '@/features/attachments/MessageAttachments'
import {
  areMessageAttachmentsMedia,
  areMessageAttachmentsPhotos,
  attachmentRasterType,
} from '@/features/attachments/mediaKind'
import { useAttachmentDownload } from '@/features/attachments/useAttachmentDownload'
import { useAttachmentPreview } from '@/features/attachments/useAttachmentPreview'
import { useAttachmentDraft } from '@/features/attachments/useAttachmentDraft'
import { useAuth } from '@/features/auth/useAuth'
import { ChatPeerAvatar } from './ChatPeerAvatar'
import {
  clearChatAccessDenial,
  getChatAccessSnapshot,
  getChatDenialGeneration,
  recordChatAccessDenial,
  subscribeChatAccess,
} from '@/features/chats/chatAccessBlock'
import { broadcastReadCommitted } from '@/features/chats/chatReadSync'
import {
  compactConnectionNoticeLabel,
  connectionStatusLabel,
} from '@/features/chats/connectionStatus'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'
import {
  formatChatDay,
  formatChatListTime,
  formatChatMessageTime,
} from '@/features/chats/formatChatListTime'
import { resolveMarkReadSeq } from '@/features/chats/markReadSeq'
import { resolvePublicReadSeq } from '@/features/chats/publicReceiptBoundary'
import { mergeThreadMessages, type ThreadMessage } from '@/features/chats/mergeThreadMessages'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { dismissVirtualKeyboardAfterSend } from '@/lib/dismissVirtualKeyboard'
import { useBrowserOnline } from '@/lib/useBrowserOnline'
import { MessageLaterMenu } from '@/features/later/MessageLaterMenu'
import { useOptionalLaterReminders } from '@/features/later/useLaterReminders'
import { useWs } from '@/features/ws/useWs'
import { cn } from '@/lib/utils'
import { ChatSearchPanel } from '@/features/chats/ChatSearchPanel'

const DESKTOP_QUERY = `(min-width: ${BREAKPOINTS.desktop}px)`
const COMPACT_QUERY = `(width < ${BREAKPOINTS.desktop}px)`
const ACTION_SURFACE = '[data-message-action-surface]'
// The feature's date popover is portaled independently of the reminder dialog.
const ACTION_OVERLAY = '[data-message-action-overlay],[data-slot="later-calendar-popup"]'

function subscribeToCompactLayout(onChange: () => void) {
  const media = window.matchMedia?.(COMPACT_QUERY)
  media?.addEventListener?.('change', onChange)
  return () => media?.removeEventListener?.('change', onChange)
}

function isCompactLayout() {
  return window.matchMedia?.(COMPACT_QUERY).matches ?? false
}
const HISTORY_PAGE_SIZE = 50
const MAX_BODY_LENGTH = 4096
/** Сколько держать подсветку после scrollIntoView. */
const HIGHLIGHT_MS = 2250
const RECEIPT_SYNC_INTERVAL_MS = 30_000
const MESSAGE_UNAVAILABLE_NOTICE = 'Сообщение недоступно'
const ACCESS_DENIED_MESSAGE = 'Нет доступа к сообщениям. Повторите попытку.'
const lastSeenFormat = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'short',
  timeStyle: 'short',
})

type HistoryStatus = 'loading' | 'ready' | 'error' | 'empty'
/** apply — страницу можно применить; stale — окно сменилось; superseded — после старта был новый отказ. */
type AccessConfirmation = 'apply' | 'stale' | 'superseded'
type MessageJump = { messageId: string; source: 'later' | 'search' }
type AttachmentPickerState = {
  identity: string
  kind: 'media' | 'file'
  caption: string
  source: { initialDraft: string } | { failedClientMsgId: string }
  sending: boolean
  sendError: string | null
}

interface ChatThreadProps {
  chatId: string
  peerUsername: string | null
  peerId?: string
  peerAvatarVersion?: string | null
  onReadCommitted?: () => void
  /** Серверный id сообщения, к которому нужно перейти (Later: «Открыть» / ссылка в списке). */
  focusMessageId?: string | null
  /** Вызывается, когда ChatThread принял focusMessageId, чтобы родитель очистил одноразовый state. */
  onFocusConsumed?: () => void
  onMessageUnavailable?: () => void
  backTo?: 'contacts' | 'later'
  /** The compact Web Later pane is a read-only context preview, not the normal thread. */
  compactLaterPreview?: {
    to: string
    state?: { focusMessageId?: string; peerUsername?: string }
  }
}

/** Окно переписки: REST-история вверх, WS send/ack/new, mark-read, индикатор связи. */
export function ChatThread({
  chatId,
  peerUsername,
  peerId,
  peerAvatarVersion,
  onReadCommitted,
  focusMessageId,
  onFocusConsumed,
  onMessageUnavailable,
  backTo,
  compactLaterPreview,
}: ChatThreadProps) {
  const { user, accessToken, coordinatorEpoch } = useAuth()
  const { client, snapshot } = useWs()
  const laterReminders = useOptionalLaterReminders()
  const composerId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const newMessagesDividerRef = useRef<HTMLDivElement>(null)
  const failedRetryTriggerRef = useRef<HTMLButtonElement>(null)
  const failedRetryPanelRef = useRef<HTMLButtonElement>(null)
  const failedRetryLabel = useId()
  const androidPilot = isAndroidTwa()
  const compactWeb =
    useSyncExternalStore(subscribeToCompactLayout, isCompactLayout, () => false) && !androidPilot
  const readOnlyPreview = compactWeb && Boolean(compactLaterPreview)
  const compactActions = compactWeb && !readOnlyPreview
  const activeActionRowRef = useRef<HTMLLIElement>(null)
  const stickToBottomRef = useRef(true)
  const markedSeqRef = useRef(0)
  const markInFlightRef = useRef(false)
  const pendingMarkSeqRef = useRef(0)
  const visibleSeqsRef = useRef(new Set<number>())
  const historyRequestRef = useRef(0)
  const messageNodeRefs = useRef(new Map<number, Element>())
  const messageElByIdRef = useRef(new Map<string, HTMLElement>())
  /** Сообщение, к которому ещё нужно перейти; сохраняется при временной ошибке для retry. */
  const jumpTargetRef = useRef<MessageJump | null>(null)
  /** Цель прокрутки и подсветки после появления строки в DOM. */
  const pendingScrollRef = useRef<MessageJump | null>(null)
  const initialLoadStartedRef = useRef(false)
  /** Пока грузится новое окно, before/after-пагинация старого окна запрещена. */
  const historyLoadingRef = useRef(false)
  const onFocusConsumedRef = useRef(onFocusConsumed)
  const onMessageUnavailableRef = useRef(onMessageUnavailable)
  const accessTokenRef = useRef(accessToken)
  const laterRemindersRef = useRef(laterReminders)
  const historyLengthRef = useRef(0)
  const accessBlockedRef = useRef(false)

  const [history, setHistory] = useState<Message[]>([])
  // null means no confirmed end of the chat; seq 0 means a confirmed empty chat.
  const [latestReadAnchor, setLatestReadAnchor] = useState<{ chatId: string; seq: number } | null>(
    null,
  )
  const [historyStatus, setHistoryStatus] = useState<HistoryStatus>('loading')
  const [historyError, setHistoryError] = useState<string | null>(null)
  const userId = user?.id ?? ''
  const sessionEpoch = coordinatorEpoch ?? 0
  /** Общая блокировка чата в сессии: обновляет и уже открытый экземпляр ChatThread. */
  const accessBlocked = useSyncExternalStore(
    subscribeChatAccess,
    () => getChatAccessSnapshot(userId, sessionEpoch, chatId).blocked,
    () => false,
  )
  const sounds = useContext(SoundContext)
  useEffect(
    () => (accessBlocked ? undefined : sounds?.openChat(chatId)),
    [accessBlocked, chatId, sounds],
  )
  const searchIdentity = `${userId}:${sessionEpoch}:${chatId}:${accessBlocked ? 'blocked' : 'active'}`
  const [actionSelection, setActionSelection] = useState<{ identity: string; id: string } | null>(
    null,
  )
  const activeActionId =
    compactActions && actionSelection?.identity === searchIdentity ? actionSelection.id : null
  if (actionSelection && activeActionId === null) setActionSelection(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const pill = activeActionRowRef.current?.querySelector(
      '[data-slot="compact-message-action-pill"]',
    )
    if (!activeActionId || !list || !pill) return

    // Sticky keeps the action beside the visible portion of a tall message. If the
    // person taps a row with less than one pill visible, reveal only the extra pixels.
    const viewport = list.getBoundingClientRect()
    const { top, bottom, height } = pill.getBoundingClientRect()
    if (bottom > viewport.bottom) {
      list.scrollTop += Math.min(height + 2, Math.ceil(bottom - viewport.bottom + 2))
    } else if (top < viewport.top) {
      list.scrollTop -= Math.min(height + 2, Math.ceil(viewport.top - top + 2))
    }
  }, [activeActionId])
  useEffect(() => {
    if (!activeActionId) return
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(ACTION_OVERLAY)) return
      if (target.closest(ACTION_SURFACE) && activeActionRowRef.current?.contains(target)) return
      setActionSelection(null)
    }
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (activeActionRowRef.current?.contains(document.activeElement)) {
        event.preventDefault()
        activeActionRowRef.current?.focus({ preventScroll: true })
      }
      setActionSelection(null)
    }
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', dismissWithEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', dismissWithEscape)
    }
  }, [activeActionId])
  useLayoutEffect(() => {
    if (accessBlocked || readOnlyPreview) return
    return () => client?.setTyping(chatId, false)
  }, [accessBlocked, chatId, client, readOnlyPreview])
  useLayoutEffect(() => {
    if (accessBlocked && peerId) client?.forgetPeerActivity(chatId, peerId)
  }, [accessBlocked, chatId, client, peerId])
  /**
   * Общая блокировка могла прийти из другого окна/запроса: при любом статусе (в т.ч. `loading`,
   * пока в полёте запрос, не способный подтвердить доступ) показываем ошибку доступа с Retry.
   * Собственная ошибка загрузки (`error`, напр. 503 после отказа) сохраняет своё сообщение.
   */
  const accessDeniedView = accessBlocked
  const viewStatus: HistoryStatus = accessDeniedView ? 'error' : historyStatus
  const viewError =
    accessDeniedView && historyStatus !== 'error' ? ACCESS_DENIED_MESSAGE : historyError
  const [hasMoreBefore, setHasMoreBefore] = useState(false)
  /** true, пока окно контекста не дошло до последнего сообщения чата. */
  const [hasMoreAfter, setHasMoreAfter] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [loadingNewer, setLoadingNewer] = useState(false)
  const [highlightedMessage, setHighlightedMessage] = useState<MessageJump | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** Панель поиска по истории открытого чата (#215). */
  const [searchState, setSearchState] = useState({ identity: searchIdentity, open: false })
  if (searchState.identity !== searchIdentity) {
    setSearchState({ identity: searchIdentity, open: false })
  }
  const searchOpen = searchState.identity === searchIdentity && searchState.open
  const [failedRetryState, setFailedRetryState] = useState<{
    identity: string
    key: string
  } | null>(null)
  const openFailedRetryKey =
    !readOnlyPreview && failedRetryState?.identity === searchIdentity ? failedRetryState.key : null
  if (failedRetryState && openFailedRetryKey === null) setFailedRetryState(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const panel = failedRetryPanelRef.current
    if (!openFailedRetryKey || !list || !panel) return
    // A card attached to the newest message can extend past the old scrollport.
    // Nudge only the feed; do not scroll the page or move the composer.
    const bottomOverflow =
      panel.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom
    if (bottomOverflow > 0) list.scrollTop += Math.ceil(bottomOverflow + 2)
  }, [openFailedRetryKey])
  useEffect(() => {
    if (!openFailedRetryKey) return
    const dismissOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-send-retry]')) {
        setFailedRetryState(null)
      }
    }
    const dismissWithEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      failedRetryTriggerRef.current?.focus()
      setFailedRetryState(null)
    }
    const desktop = window.matchMedia?.(DESKTOP_QUERY)
    const closeOnDesktop = (event: MediaQueryListEvent) => {
      if (event.matches) setFailedRetryState(null)
    }
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', dismissWithEscape)
    desktop?.addEventListener?.('change', closeOnDesktop)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', dismissWithEscape)
      desktop?.removeEventListener?.('change', closeOnDesktop)
    }
  }, [openFailedRetryKey])
  const [draft, setDraft] = useState('')
  const draftIdentity = `${userId}:${sessionEpoch}:${chatId}`
  const [draftOwner, setDraftOwner] = useState(draftIdentity)
  if (draftOwner !== draftIdentity) {
    setDraftOwner(draftIdentity)
    setDraft('')
  }
  const [pickerState, setPickerState] = useState<AttachmentPickerState | null>(null)
  if (pickerState && pickerState.identity !== searchIdentity) setPickerState(null)
  const picker = pickerState?.identity === searchIdentity ? pickerState : null
  // Keep the transaction identity separate from React state: a second tap,
  // a session change or closing the dialog can happen while HTTP is pending.
  const attachmentSendRef = useRef<symbol | null>(null)
  const [pickerContext, setPickerContext] = useState({ client, readOnlyPreview })
  if (pickerContext.client !== client || pickerContext.readOnlyPreview !== readOnlyPreview) {
    setPickerContext({ client, readOnlyPreview })
    if (picker?.sending) {
      setPickerState({
        ...picker,
        sending: false,
        sendError: readOnlyPreview
          ? 'Режим просмотра изменился. Повторите.'
          : 'Соединение изменилось. Повторите.',
      })
    }
  }
  useLayoutEffect(() => {
    return () => {
      attachmentSendRef.current = null
    }
  }, [searchIdentity, client, readOnlyPreview])
  const [composerOverFeed, setComposerOverFeed] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [visibilityTick, setVisibilityTick] = useState(0)
  const [visibleSeqs, setVisibleSeqs] = useState<readonly number[]>([])
  const [visibilityPreviewMode, setVisibilityPreviewMode] = useState(readOnlyPreview)
  if (visibilityPreviewMode !== readOnlyPreview) {
    setVisibilityPreviewMode(readOnlyPreview)
    setVisibleSeqs([])
  }
  const [showNewMessagesChip, setShowNewMessagesChip] = useState(false)
  const [newMessagesBoundary, setNewMessagesBoundary] = useState<{
    id: string
    seq: number
    identity: string
    awaiting: boolean
  } | null>(null)
  const settleNewMessagesBoundary = useCallback(() => {
    // At the bottom the jump button is no longer needed, but the person has only
    // just reached the divider. Keep the line until a new burst or a new window.
    setNewMessagesBoundary((boundary) =>
      boundary?.awaiting ? { ...boundary, awaiting: false } : boundary,
    )
  }, [])
  /** Тик после restore scroll (before_seq) — пересчитать chip по геометрии. */
  const [layoutTick, setLayoutTick] = useState(0)
  /**
   * Серверные message id, уже учтённые для chip.
   * Chip — только на первое появление входящего ниже/на нижней границе окна ленты.
   * before_seq помечает id без chip; seq только для порядка ленты.
   */
  const knownMessageIdsRef = useRef(new Set<string>())

  useEffect(() => {
    // При блокировке не сохраняем «есть лента» для preserveFeed — иначе Retry+кэш.
    historyLengthRef.current = accessBlocked ? 0 : history.length
  }, [accessBlocked, history.length])

  useEffect(() => {
    accessBlockedRef.current = accessBlocked
  }, [accessBlocked])

  const resetVisibleSeqs = useCallback(() => {
    visibleSeqsRef.current = new Set()
    setVisibleSeqs([])
  }, [])

  useLayoutEffect(() => {
    if (!readOnlyPreview) return
    // Do not carry intersections from an ordinary thread into or through the Later preview.
    pendingMarkSeqRef.current = 0
    visibleSeqsRef.current = new Set()
  }, [readOnlyPreview])

  /** LATER-17 / #184: отказ в доступе общий для чата в сессии. */
  const showAccessDenied = useCallback(() => {
    setHistory([])
    setHasMoreBefore(false)
    setHasMoreAfter(false)
    setLatestReadAnchor(null)
    resetVisibleSeqs()
    knownMessageIdsRef.current = new Set()
    setShowNewMessagesChip(false)
    setNewMessagesBoundary(null)
    setHistoryError(ACCESS_DENIED_MESSAGE)
    setHistoryStatus('error')
  }, [resetVisibleSeqs])

  const denyHistoryAccess = useCallback(() => {
    recordChatAccessDenial(userId, sessionEpoch, chatId)
    showAccessDenied()
  }, [chatId, sessionEpoch, showAccessDenied, userId])

  const attachmentContext = {
    chatId,
    userId,
    accessToken,
    coordinatorEpoch,
    disabled: accessBlocked || !userId,
  }
  const attachmentDraft = useAttachmentDraft(attachmentContext, denyHistoryAccess)
  const attachmentDownload = useAttachmentDownload(attachmentContext, denyHistoryAccess)
  const attachmentPreview = useAttachmentPreview(attachmentContext, denyHistoryAccess)

  const denySearchAccess = useCallback(() => {
    setSearchState({ identity: searchIdentity, open: false })
    denyHistoryAccess()
  }, [denyHistoryAccess, searchIdentity])

  /**
   * Успешный History/Context подтверждает доступ только если запрос начат после последнего отказа.
   * Даже при устаревшем окне (requestId) разблокируем, но страницу в ленту не применяем.
   */
  const confirmAccessIfCurrent = useCallback(
    (denialGenAtStart: number, requestId: number): AccessConfirmation => {
      if (getChatDenialGeneration(userId, sessionEpoch, chatId) !== denialGenAtStart) {
        return 'superseded'
      }
      clearChatAccessDenial(userId, sessionEpoch, chatId)
      return requestId === historyRequestRef.current ? 'apply' : 'stale'
    },
    [chatId, sessionEpoch, userId],
  )

  const loadInitial = useCallback(async () => {
    // Токен ротируется каждые ~14 мин: читаем актуальный, но не перезагружаем ленту (и окно прыжка).
    const accessToken = accessTokenRef.current
    if (!accessToken) return
    initialLoadStartedRef.current = true
    historyLoadingRef.current = true
    const requestId = ++historyRequestRef.current
    const preserveFeed = historyLengthRef.current > 0 && !accessBlockedRef.current
    if (!preserveFeed) {
      setHistoryStatus('loading')
      knownMessageIdsRef.current = new Set()
      setShowNewMessagesChip(false)
      setNewMessagesBoundary(null)
    }
    setHistoryError(null)
    // Границы окна (hasMoreBefore/After) не сбрасываем до applyPage / denyHistoryAccess:
    // при временной ошибке старое окно остаётся целым, и WS-хвост не подмешивается рядом с Retry.
    setLatestReadAnchor(null)
    resetVisibleSeqs()
    pendingScrollRef.current = null

    /**
     * Ответ из прошлого поколения отказа не применяем, но актуальное окно не оставляем в loading:
     * показываем ошибку доступа с Retry (пост-отказный запрос вернёт ленту).
     */
    const settleConfirmation = (confirmation: AccessConfirmation): boolean => {
      if (confirmation === 'superseded' && requestId === historyRequestRef.current) {
        showAccessDenied()
      }
      return confirmation === 'apply'
    }

    try {
      const applyPage = (
        messages: Message[],
        hasBefore: boolean,
        hasAfter: boolean,
        windowMode: 'latest' | 'context',
        denialGenAtStart: number,
      ) => {
        if (!settleConfirmation(confirmAccessIfCurrent(denialGenAtStart, requestId))) return
        const isLatest = windowMode === 'latest'
        setShowNewMessagesChip(false)
        setNewMessagesBoundary(null)
        setHistory(messages)
        setLatestReadAnchor(isLatest ? { chatId, seq: messages.at(-1)?.seq ?? 0 } : null)
        setHasMoreBefore(hasBefore)
        setHasMoreAfter(hasAfter)
        setHistoryStatus(messages.length === 0 ? 'empty' : 'ready')
        stickToBottomRef.current = isLatest
        for (const item of messages) knownMessageIdsRef.current.add(item.id)
      }

      const reportUnavailableTarget = (messageId: string) => {
        const reminders = laterRemindersRef.current
        const stale = reminders?.entries.find((entry) => entry.message.id === messageId)
        if (stale) reminders?.removeEntry(stale.id)
        const showUnavailable = onMessageUnavailableRef.current
        if (showUnavailable) showUnavailable()
        else setNotice(MESSAGE_UNAVAILABLE_NOTICE)
      }

      const target = jumpTargetRef.current
      if (target) {
        const contextDenialGen = getChatDenialGeneration(userId, sessionEpoch, chatId)
        try {
          const context = await getMessageContext(chatId, target.messageId, accessToken, {
            limit: HISTORY_PAGE_SIZE,
          })
          if (requestId !== historyRequestRef.current) {
            // Устаревший ответ подтверждает доступ, но не должен менять цель нового перехода.
            settleConfirmation(confirmAccessIfCurrent(contextDenialGen, requestId))
            return
          }
          // Подтверждаем доступ даже если окно уже сменилось; страницу применяем только к актуальному.
          jumpTargetRef.current = null
          pendingScrollRef.current = { ...target, messageId: context.target_message_id }
          applyPage(
            context.messages,
            context.has_more_before,
            context.has_more_after,
            'context',
            contextDenialGen,
          )
          return
        } catch (error) {
          if (error instanceof ApiError && error.status === 403) {
            // Отказ Context: фиксируем denial даже для устаревшего прыжка той же сессии.
            const stale = requestId !== historyRequestRef.current
            denyHistoryAccess()
            if (!stale) {
              jumpTargetRef.current = null
              reportUnavailableTarget(target.messageId)
            }
            return
          }
          if (requestId !== historyRequestRef.current) return
          if (!(error instanceof ApiError && error.status === 404)) {
            // Временная ошибка: цель сохраняем, «Повторить» снова запросит контекст.
            setHistoryStatus('error')
            setHistoryError(
              loadErrorMessage(error, 'Не удалось открыть сообщение. Повторите попытку.'),
            )
            return
          }
          // 404: сообщение недоступно — убираем запись Later и пробуем обычную ленту.
          jumpTargetRef.current = null
          reportUnavailableTarget(target.messageId)
        }
      }

      // Отдельное поколение на History, в т.ч. после Context 404.
      const historyDenialGen = getChatDenialGeneration(userId, sessionEpoch, chatId)
      try {
        const page = await getMessageHistory(chatId, accessToken, { limit: HISTORY_PAGE_SIZE })
        applyPage(page.messages, page.has_more_before, false, 'latest', historyDenialGen)
      } catch (error) {
        const denied = error instanceof ApiError && (error.status === 403 || error.status === 404)
        if (denied) {
          denyHistoryAccess()
          return
        }
        if (requestId !== historyRequestRef.current) return
        setHistoryStatus('error')
        setHistoryError(
          loadErrorMessage(error, 'Не удалось загрузить сообщения. Повторите попытку.'),
        )
      }
    } finally {
      if (requestId === historyRequestRef.current) historyLoadingRef.current = false
    }
  }, [
    chatId,
    confirmAccessIfCurrent,
    denyHistoryAccess,
    resetVisibleSeqs,
    sessionEpoch,
    showAccessDenied,
    userId,
  ])

  useEffect(() => {
    accessTokenRef.current = accessToken
    laterRemindersRef.current = laterReminders
    onFocusConsumedRef.current = onFocusConsumed
    onMessageUnavailableRef.current = onMessageUnavailable
  })

  // До mount-загрузки: запоминаем цель. Для уже открытого чата — сразу грузим её контекст.
  useEffect(() => {
    if (!focusMessageId) return
    jumpTargetRef.current = { messageId: focusMessageId, source: 'later' }
    onFocusConsumedRef.current?.()
    if (initialLoadStartedRef.current) void loadInitial()
  }, [focusMessageId, loadInitial])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadInitial()
    }, 0)
    return () => {
      window.clearTimeout(timer)
      historyRequestRef.current += 1
    }
  }, [loadInitial])

  const loadOlder = useCallback(async () => {
    if (historyLoadingRef.current) return
    // Только готовое окно: после 503 перехода loadOlder иначе снимет «Повторить».
    if (viewStatus !== 'ready') return
    if (!accessToken || loadingOlder || !hasMoreBefore || history.length === 0) return
    const oldest = history[0]
    if (!oldest) return
    const list = listRef.current
    const previousHeight = list?.scrollHeight ?? 0
    const requestId = historyRequestRef.current
    const denialGenAtStart = getChatDenialGeneration(userId, sessionEpoch, chatId)
    setLoadingOlder(true)
    try {
      const page = await getMessageHistory(chatId, accessToken, {
        beforeSeq: oldest.seq,
        limit: HISTORY_PAGE_SIZE,
      })
      // Устаревшее окно не подмешиваем; ответ до последнего отказа не разблокирует.
      if (confirmAccessIfCurrent(denialGenAtStart, requestId) !== 'apply') return
      setHistory((prev) => {
        const seen = new Set(prev.map((item) => item.id))
        const older = page.messages.filter((item) => !seen.has(item.id))
        for (const item of older) knownMessageIdsRef.current.add(item.id)
        return [...older, ...prev]
      })
      setHasMoreBefore(page.has_more_before)
      setHistoryStatus('ready')
      requestAnimationFrame(() => {
        if (!list) return
        list.scrollTop = list.scrollHeight - previousHeight
        // После восстановления прокрутки — измерить новые входящие (WS во время before_seq).
        requestAnimationFrame(() => setLayoutTick((value) => value + 1))
      })
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        denyHistoryAccess()
        return
      }
      if (requestId !== historyRequestRef.current) return
      setHistoryError('Не удалось подгрузить историю.')
    } finally {
      setLoadingOlder(false)
    }
  }, [
    accessToken,
    chatId,
    confirmAccessIfCurrent,
    denyHistoryAccess,
    hasMoreBefore,
    history,
    viewStatus,
    loadingOlder,
    sessionEpoch,
    userId,
  ])

  /** Продолжает обычную after_seq-пагинацию вниз от окна контекста до последнего сообщения. */
  const loadNewer = useCallback(async () => {
    if (historyLoadingRef.current) return
    if (viewStatus !== 'ready') return
    if (!accessToken || loadingNewer || !hasMoreAfter || history.length === 0) return
    const newest = history[history.length - 1]
    if (!newest) return
    const requestId = historyRequestRef.current
    const denialGenAtStart = getChatDenialGeneration(userId, sessionEpoch, chatId)
    setLoadingNewer(true)
    try {
      const page = await getMessageHistory(chatId, accessToken, {
        afterSeq: newest.seq,
        limit: HISTORY_PAGE_SIZE,
      })
      if (confirmAccessIfCurrent(denialGenAtStart, requestId) !== 'apply') return
      setHistory((prev) => {
        const seen = new Set(prev.map((item) => item.id))
        const newer = page.messages.filter((item) => !seen.has(item.id))
        // Догруженные вниз сообщения не должны показывать chip «Новые сообщения».
        for (const item of newer) knownMessageIdsRef.current.add(item.id)
        return [...prev, ...newer]
      })
      setHasMoreAfter(page.has_more_after)
      if (!page.has_more_after) {
        setLatestReadAnchor({ chatId, seq: page.messages.at(-1)?.seq ?? newest.seq })
      }
      setHistoryError(null)
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
        denyHistoryAccess()
        return
      }
      if (requestId !== historyRequestRef.current) return
      setHistoryError('Не удалось подгрузить новые сообщения.')
    } finally {
      setLoadingNewer(false)
    }
  }, [
    accessToken,
    chatId,
    confirmAccessIfCurrent,
    denyHistoryAccess,
    hasMoreAfter,
    history,
    viewStatus,
    loadingNewer,
    sessionEpoch,
    userId,
  ])

  /** Выход из окна контекста к последним сообщениям чата. */
  const jumpToLatest = useCallback(() => {
    jumpTargetRef.current = null
    void loadInitial()
  }, [loadInitial])

  const messages = useMemo(() => {
    if (!user || accessBlocked) return []
    const peerReceipts = (snapshot.receipts ?? []).find(
      (receipt) => receipt.chatId === chatId && receipt.userId !== user.id,
    )
    return mergeThreadMessages({
      currentUserId: user.id,
      chatId,
      history,
      // Пока окно не дошло до конца чата, WS-сообщения новее окна не вставляем (дыра в ленте).
      windowMaxSeq: hasMoreAfter ? (history[history.length - 1]?.seq ?? null) : null,
      wsMessages: snapshot.messages,
      pending: snapshot.pending,
      peerReceipts,
    })
  }, [
    accessBlocked,
    chatId,
    hasMoreAfter,
    history,
    snapshot.messages,
    snapshot.pending,
    snapshot.receipts,
    user,
  ])

  useEffect(() => {
    if (!client || !accessToken || !user) return
    let cancelled = false
    let inFlight = false
    const controller = new AbortController()
    const refresh = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const receipts = await getChatReceipts(chatId, accessToken, controller.signal)
        if (!cancelled && receipts.chat_id.toLowerCase() === chatId.toLowerCase()) {
          client.mergeReceiptSnapshot(receipts)
        }
      } catch {
        // Keep the latest WS cursors; the next periodic or foreground sync retries.
      } finally {
        inFlight = false
      }
    }
    void refresh()
    const onVisibility = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, RECEIPT_SYNC_INTERVAL_MS)
    return () => {
      cancelled = true
      controller.abort()
      document.removeEventListener('visibilitychange', onVisibility)
      window.clearInterval(timer)
    }
  }, [accessToken, chatId, client, snapshot.recoveryVersion, snapshot.transport, user])

  if (
    openFailedRetryKey &&
    !messages.some((message) => message.key === openFailedRetryKey && message.status === 'failed')
  ) {
    setFailedRetryState(null)
  }

  if (activeActionId && !messages.some((message) => message.id === activeActionId)) {
    setActionSelection(null)
  }

  const showFeed = !accessBlocked && messages.length > 0
  const feedOverlapsComposer = !readOnlyPreview && showFeed && viewStatus !== 'loading'
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  let previousDay = ''

  // WS snapshots can rebuild the same rows when only the header or receipts change.
  const messageRowOrder = useMemo(() => messages.map(({ key }) => key).join('\n'), [messages])
  useEffect(() => {
    if (!showFeed || !stickToBottomRef.current) return
    const list = listRef.current
    if (!list) return
    list.scrollTop = list.scrollHeight
  }, [history, messageRowOrder, showFeed])

  useEffect(() => {
    if (stickToBottomRef.current) {
      for (const item of messages) {
        if (item.id) knownMessageIdsRef.current.add(item.id)
      }
      setShowNewMessagesChip(false)
      settleNewMessagesBoundary()
      return
    }

    let cancelled = false
    const measure = () => {
      if (cancelled || stickToBottomRef.current) return
      const list = listRef.current
      if (!list) return
      const listBottom = list.getBoundingClientRect().bottom + getComposerOverlap(list)
      let showChip = false
      let firstNew: { id: string; seq: number } | null = null
      for (const item of messages) {
        if (!item.id) continue
        if (item.mine) {
          knownMessageIdsRef.current.add(item.id)
          continue
        }
        if (knownMessageIdsRef.current.has(item.id)) continue
        const row = messageElByIdRef.current.get(item.id)
        if (!row) continue
        const rowRect = row.getBoundingClientRect()
        // jsdom/нулевой layout: не фиксируем id, пока нет реальной геометрии (иначе chip теряется).
        if (rowRect.width === 0 && rowRect.height === 0) continue
        knownMessageIdsRef.current.add(item.id)
        // Верх строки на нижней границе окна или ниже → chip. Частично видимое / выше — нет.
        // Уже показанный chip не гасим видимым входящим.
        if (rowRect.top >= listBottom) {
          showChip = true
          if (!firstNew && item.seq != null) firstNew = { id: item.id, seq: item.seq }
        }
      }
      if (showChip) setShowNewMessagesChip(true)
      if (firstNew && !androidPilot) {
        const earliest = { ...firstNew, identity: searchIdentity, awaiting: true }
        setNewMessagesBoundary((current) =>
          current?.awaiting && current.identity === searchIdentity && current.seq <= earliest.seq
            ? current
            : earliest,
        )
      }
    }

    // Два кадра: после отрисовки строки и после возможного restore scroll.
    const frame = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(measure)
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [androidPilot, layoutTick, messages, searchIdentity, settleNewMessagesBoundary])

  useEffect(() => {
    if (!highlightedMessage) return
    const timer = window.setTimeout(() => setHighlightedMessage(null), HIGHLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [highlightedMessage])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 6000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const connectionLabel = connectionStatusLabel(snapshot.transport)
  const browserOnline = useBrowserOnline()
  // A Later preview keeps its previous offline-only treatment. A normal thread
  // owns one mobile notice for both disruptions, including when search hides its header.
  const mobileConnectionLabel =
    !androidPilot && (!readOnlyPreview || (!browserOnline && !searchOpen))
      ? compactConnectionNoticeLabel(snapshot.transport, browserOnline)
      : null
  const mobileConnectionNotice = mobileConnectionLabel ? (
    <p
      data-slot="mobile-chat-offline-status"
      role="status"
      className={cn(
        'text-center text-sm/5 text-[#EF4444] md:hidden dark:text-red-400',
        searchOpen ? 'shrink-0 bg-card py-1' : 'basis-full',
      )}
    >
      {mobileConnectionLabel}
    </p>
  ) : null
  const syncedCursor = client?.getSyncedCursor(chatId) ?? 0
  const latestPageEnd = latestReadAnchor?.chatId === chatId ? latestReadAnchor.seq : null

  useEffect(() => {
    if (readOnlyPreview || typeof IntersectionObserver === 'undefined') return
    if (viewStatus !== 'ready' && viewStatus !== 'empty') return
    const root = listRef.current
    if (!root) return
    const visibleInWindow = visibleSeqsRef.current

    // Только фактическое пересечение с viewport — порог 80 px для stick-to-bottom сюда не переносим.
    const observeMessages = () =>
      new IntersectionObserver(
        (entries) => {
          if (document.hidden || visibleSeqsRef.current !== visibleInWindow) return
          let changed = false
          for (const entry of entries) {
            if (
              !entry.isIntersecting ||
              entry.intersectionRect.width <= 0 ||
              entry.intersectionRect.height <= 0
            )
              continue
            const seqAttr = (entry.target as HTMLElement).dataset.seq
            const seq = seqAttr ? Number(seqAttr) : NaN
            if (!Number.isFinite(seq) || seq <= 0 || visibleInWindow.has(seq)) continue
            visibleInWindow.add(seq)
            changed = true
          }
          if (changed) {
            setVisibleSeqs(Array.from(visibleInWindow).sort((a, b) => a - b))
          }
        },
        // A tiny positive threshold distinguishes edge contact (ratio 0) from
        // any visible area, including bubbles taller than the viewport.
        { root, rootMargin: `0px 0px ${getComposerOverlap(root)}px`, threshold: Number.EPSILON },
      )

    let observer: IntersectionObserver
    const observe = () => {
      observer?.disconnect()
      observer = observeMessages()
      for (const node of messageNodeRefs.current.values()) observer.observe(node)
    }
    const desktop = window.matchMedia?.(DESKTOP_QUERY)
    desktop?.addEventListener?.('change', observe)
    observe()

    return () => {
      desktop?.removeEventListener?.('change', observe)
      observer.disconnect()
    }
  }, [messages, readOnlyPreview, viewStatus, visibilityTick])

  useEffect(() => {
    if (readOnlyPreview || !client || !user || document.hidden) return
    if (viewStatus !== 'ready' && viewStatus !== 'empty') return
    const base = client.getReceipts(chatId, user.id)?.readSeq ?? 0
    const seq = resolvePublicReadSeq({
      base,
      syncedCursor,
      history,
      messages: snapshot.messages,
      chatId,
      currentUserId: user.id,
      visibleSeqs: visibleSeqsRef.current,
      latestPageEnd,
    })
    if (seq > base) client.sendReceipt('message.read', chatId, seq)
  }, [
    chatId,
    client,
    history,
    latestPageEnd,
    readOnlyPreview,
    snapshot.messages,
    snapshot.receipts,
    syncedCursor,
    user,
    viewStatus,
    visibilityTick,
    visibleSeqs,
  ])

  useEffect(() => {
    if (readOnlyPreview || !accessToken || !user || document.hidden) return
    if (viewStatus !== 'ready' && viewStatus !== 'empty') return

    const seqToMark = resolveMarkReadSeq({
      visibleSeqs,
      messages,
      historySyncState: snapshot.history,
      syncedCursor,
    })
    if (seqToMark <= markedSeqRef.current) return

    if (markInFlightRef.current) {
      pendingMarkSeqRef.current = Math.max(pendingMarkSeqRef.current, seqToMark)
      return
    }

    markInFlightRef.current = true
    const requested = seqToMark
    void markChatRead(chatId, requested, accessToken)
      .then(() => {
        if (requested > markedSeqRef.current) markedSeqRef.current = requested
        onReadCommitted?.()
        broadcastReadCommitted(user.id, sessionEpoch)
      })
      .catch(() => {
        // Временная ошибка: повторим, когда снова изменится лента / видимость.
      })
      .finally(() => {
        markInFlightRef.current = false
        const pending = pendingMarkSeqRef.current
        pendingMarkSeqRef.current = 0
        if (pending > markedSeqRef.current) {
          setVisibilityTick((value) => value + 1)
        }
      })
  }, [
    accessToken,
    chatId,
    viewStatus,
    messages,
    onReadCommitted,
    readOnlyPreview,
    sessionEpoch,
    snapshot.history,
    syncedCursor,
    user,
    visibilityTick,
    visibleSeqs,
  ])

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) setVisibilityTick((value) => value + 1)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    const list = listRef.current
    if (!list || !feedOverlapsComposer || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      setComposerOverFeed(getScrollDistanceFromBottom(list) > 1)
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [feedOverlapsComposer])

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const target = event.currentTarget
    const distanceFromBottom = getScrollDistanceFromBottom(target)
    setComposerOverFeed(distanceFromBottom > 1)
    const atBottom = distanceFromBottom < 80
    // В окне контекста низ ленты — не конец чата: к нему не «прилипаем».
    stickToBottomRef.current = atBottom && !hasMoreAfter
    if (atBottom) {
      setShowNewMessagesChip(false)
      settleNewMessagesBoundary()
    }
    if (target.scrollTop < 48) void loadOlder()
    if (hasMoreAfter && distanceFromBottom < 48) void loadNewer()
  }

  const jumpToNewMessages = () => {
    setShowNewMessagesChip(false)
    settleNewMessagesBoundary()
    const list = listRef.current
    if (!list) return
    const divider = newMessagesDividerRef.current
    if (divider?.offsetHeight) {
      // Only compact web displays the divider. Jump to the boundary, not past it.
      list.scrollTop +=
        divider.getBoundingClientRect().top -
        list.getBoundingClientRect().top -
        (list.clientHeight - divider.offsetHeight) / 2
      return
    }
    stickToBottomRef.current = true
    list.scrollTop = list.scrollHeight
  }

  const bindMessageNode = (message: ThreadMessage, node: HTMLElement | null) => {
    if (message.seq != null) {
      if (node) messageNodeRefs.current.set(message.seq, node)
      else messageNodeRefs.current.delete(message.seq)
    }
    if (message.id) {
      if (node) messageElByIdRef.current.set(message.id, node)
      else messageElByIdRef.current.delete(message.id)
      const target = pendingScrollRef.current
      if (node && target?.messageId === message.id) {
        // Строка цели уже в DOM: прокрутить к центру и подсветить.
        pendingScrollRef.current = null
        node.scrollIntoView?.({ block: 'center' })
        setHighlightedMessage(target)
      }
    }
  }

  const queueMessage = (
    body: string,
    attachments?: readonly MessageAttachment[],
    failedClientMsgId?: string,
  ) => {
    if (
      readOnlyPreview ||
      accessBlocked ||
      !client ||
      !user ||
      getChatAccessSnapshot(userId, sessionEpoch, chatId).blocked
    ) {
      return 'Нет доступа к отправке сообщения'
    }
    if (body.length > MAX_BODY_LENGTH) return `Сообщение не длиннее ${MAX_BODY_LENGTH} символов`
    const transport = client.getSnapshot().transport
    if (transport === 'auth_failed' || transport === 'stopped') return 'Нет соединения для отправки'
    try {
      if (failedClientMsgId) {
        const replacement = client.replaceUnavailableAttachmentMessage(
          chatId,
          failedClientMsgId,
          body,
          attachments ?? [],
        )
        if (!replacement) return 'Сообщение уже не ожидает повторной отправки.'
      } else if (attachments?.length) client.sendMessage(chatId, body, attachments)
      else client.sendMessage(chatId, body)
      stickToBottomRef.current = true
      // Отправка из окна контекста возвращает ленту к последним сообщениям.
      if (hasMoreAfter) jumpToLatest()
      if (historyStatus === 'empty') setHistoryStatus('ready')
      // Close the on-screen keyboard while keeping focus for repeated keyboard sends.
      dismissVirtualKeyboardAfterSend()
      return null
    } catch {
      return 'Не удалось отправить сообщение'
    }
  }

  const send = (event: FormEvent) => {
    event.preventDefault()
    const body = draft.trim()
    if (readOnlyPreview || accessBlocked || picker || !body || !client || !user) return
    const error = queueMessage(body)
    if (!error) setDraft('')
    setSendError(error)
  }

  const closeAttachments = () => {
    attachmentSendRef.current = null
    attachmentDraft.clear()
    setPickerState(null)
  }

  useTwaBack(searchOpen, 20, () => setSearchState({ identity: searchIdentity, open: false }))
  useTwaBack(picker !== null, 50, () => {
    if (!picker?.sending) closeAttachments()
  })

  const openAttachments = (kind: 'media' | 'file', failed?: ThreadMessage) => {
    if (readOnlyPreview || accessBlocked || !client || !accessToken) return
    if (failed && (!failed.clientMsgId || failed.chatId !== chatId.toLowerCase())) return
    setSendError(null)
    client.setTyping(chatId, false)
    setPickerState({
      identity: searchIdentity,
      kind,
      caption: failed?.body ?? draft,
      source: failed?.clientMsgId
        ? { failedClientMsgId: failed.clientMsgId }
        : { initialDraft: draft },
      sending: false,
      sendError: null,
    })
    void attachmentDraft.loadLimits()
  }

  const sendAttachments = async () => {
    if (readOnlyPreview || !picker || attachmentSendRef.current || accessBlocked || !client) return
    const request = Symbol()
    attachmentSendRef.current = request
    setPickerState({ ...picker, sending: true, sendError: null })
    let sendFailure: string | null = null
    try {
      const attachments = await attachmentDraft.prepare()
      if (attachmentSendRef.current !== request || !attachments?.length) return
      const { source } = picker
      sendFailure = queueMessage(
        picker.caption.trim(),
        attachments,
        'failedClientMsgId' in source ? source.failedClientMsgId : undefined,
      )
      if (!sendFailure) {
        // An independent composer draft may have been typed after the failed send.
        if ('initialDraft' in source) {
          setDraft((current) => (current === source.initialDraft ? '' : current))
        }
        closeAttachments()
      }
    } catch {
      sendFailure = 'Не удалось подготовить вложения. Повторите попытку.'
    } finally {
      if (attachmentSendRef.current === request) {
        attachmentSendRef.current = null
        setPickerState((current) =>
          current?.identity === picker.identity
            ? { ...current, sending: false, sendError: sendFailure }
            : current,
        )
      }
    }
  }

  const retry = (message: ThreadMessage) => {
    if (readOnlyPreview || !client || !message.clientMsgId) return
    client.retryMessage(message.clientMsgId)
  }

  const title = peerUsername?.trim() || 'Чат'
  const canSend = Boolean(!readOnlyPreview && draft.trim() && client && !accessBlocked)
  const canAttach = Boolean(
    !readOnlyPreview &&
    accessToken &&
    client &&
    !accessBlocked &&
    snapshot.transport !== 'auth_failed' &&
    snapshot.transport !== 'stopped',
  )
  const attachmentLimits = attachmentDraft.limits
  const acceptedAttachmentTypes = attachmentLimits?.uploads_enabled
    ? attachmentAcceptValue(attachmentLimits, picker?.kind ?? 'file')
    : ''
  const attachmentLimitDescription = attachmentLimits?.uploads_enabled
    ? `До ${Math.min(3, attachmentLimits.max_files_per_message)} файлов · ${formatAttachmentSize(attachmentLimits.max_file_bytes)} на файл · ${formatAttachmentSize(attachmentLimits.max_message_bytes)} всего`
    : undefined
  const peerPresence = accessBlocked
    ? undefined
    : snapshot.presence.find((entry) => entry.user_id === peerId)
  const peerTyping =
    !accessBlocked &&
    snapshot.typing.some(
      (entry) => entry.chat_id === chatId.toLowerCase() && entry.user_id === peerId,
    )
  const presenceStatus = peerPresence?.status ?? 'unknown'
  const showPresenceLabel = !compactWeb || presenceStatus !== 'unknown'
  const minimalEmptyThread = compactWeb || backTo === 'contacts'
  const compactLoadingComposer = compactWeb && viewStatus === 'loading'

  return (
    <section
      className="relative flex h-full min-h-0 w-full flex-col bg-background lg:[--chat-composer-height:4.5rem]"
      aria-label={`Чат с ${title}`}
      data-slot="chat-thread"
    >
      <header
        className={cn(
          // Figma Chat Header mobile 477:52106 / tablet 477:53736: 72, отступы 16/24, «назад» 44, аватар 36
          'flex min-h-[72px] shrink-0 items-center gap-3 border-b border-border bg-card px-4 py-3 md:px-6 lg:pr-6 lg:pl-10',
          searchOpen && 'max-md:hidden',
          mobileConnectionLabel && !searchOpen && 'max-md:flex-wrap max-md:gap-y-1',
        )}
      >
        {!searchOpen ? mobileConnectionNotice : null}
        <Link
          to={backTo ? '/' + backTo : '/'}
          replace={Boolean(backTo)}
          className={cn(
            'inline-flex size-11 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground hover:bg-accent lg:size-9 lg:rounded-lg',
            backTo !== 'later' && 'lg:hidden',
          )}
          aria-label={
            backTo === 'later'
              ? 'К списку напоминаний'
              : backTo === 'contacts'
                ? 'К списку контактов'
                : 'К списку чатов'
          }
        >
          {compactWeb ? (
            <ChevronLeft className="size-5 text-[#38BDF8]" aria-hidden="true" />
          ) : (
            <ArrowLeft className="size-5" aria-hidden="true" />
          )}
        </Link>
        <span className="relative inline-flex shrink-0">
          <ChatPeerAvatar
            key={JSON.stringify([searchIdentity, peerId, peerAvatarVersion, Boolean(accessToken)])}
            userId={peerId}
            username={title}
            avatarVersion={peerAvatarVersion}
            allowOpen={!accessBlocked && Boolean(accessToken)}
            className="max-lg:size-9"
          />
          {peerPresence?.status === 'online' && (
            <span className="pointer-events-none absolute right-0 bottom-0 size-3 rounded-full border-2 border-card bg-green-500" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold max-lg:text-lg/6">{title}</h2>
          {peerTyping || showPresenceLabel || peerPresence?.last_seen_at ? (
            <p className="text-sm text-muted-foreground" role="status">
              {peerTyping ? (
                'печатает…'
              ) : (
                <>
                  {showPresenceLabel ? <span lang="en">{presenceStatus}</span> : null}
                  {peerPresence?.last_seen_at && (
                    <>
                      {showPresenceLabel ? ' · ' : null}
                      <time dateTime={peerPresence.last_seen_at}>
                        {lastSeenFormat.format(new Date(peerPresence.last_seen_at))}
                      </time>
                    </>
                  )}
                </>
              )}
            </p>
          ) : null}
          {connectionLabel ? (
            <p
              className={cn(
                'truncate text-xs text-amber-700 dark:text-amber-400',
                mobileConnectionLabel && 'max-md:hidden',
              )}
              role="status"
            >
              {connectionLabel}
            </p>
          ) : null}
        </div>
        {!accessBlocked ? (
          <button
            type="button"
            onClick={() => setSearchState({ identity: searchIdentity, open: !searchOpen })}
            aria-label={searchOpen ? 'Закрыть поиск' : 'Поиск по сообщениям'}
            aria-pressed={searchOpen}
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] active:bg-border',
              searchOpen
                ? 'bg-border text-foreground'
                : 'text-muted-foreground hover:bg-background hover:text-foreground dark:hover:bg-muted',
            )}
          >
            <Search className="size-5" />
          </button>
        ) : null}
      </header>

      {searchOpen ? mobileConnectionNotice : null}

      {searchOpen && !accessBlocked ? (
        <ChatSearchPanel
          key={searchIdentity}
          chatId={chatId}
          accessToken={accessToken}
          currentUserId={userId}
          currentUsername={user?.username ?? 'Вы'}
          peerUsername={title}
          onAccessDenied={denySearchAccess}
          onOpenMessage={(messageId) => {
            // Переход к результату через существующий маршрут окна контекста History.
            jumpTargetRef.current = { messageId, source: 'search' }
            pendingScrollRef.current = null
            void loadInitial()
          }}
          onClose={() => setSearchState({ identity: searchIdentity, open: false })}
        />
      ) : null}

      {notice ? (
        <p
          className="border-b border-border bg-muted px-4 py-2 text-center text-sm text-muted-foreground"
          role="status"
        >
          {notice}
        </p>
      ) : null}

      <div
        ref={listRef}
        className={cn(
          'relative min-h-0 flex-1 overflow-y-auto overscroll-y-contain py-4 lg:px-6',
          compactWeb ? 'px-4 md:px-6' : 'px-3 md:px-5',
          feedOverlapsComposer &&
            'lg:mb-[calc(-1*var(--chat-composer-height))] lg:scroll-pb-(--chat-composer-height) lg:pb-[calc(1rem+var(--chat-composer-height))]',
          (backTo === 'contacts' ||
            (!showFeed && (viewStatus === 'loading' || viewStatus === 'error'))) &&
            'max-lg:bg-muted/40',
        )}
        onScroll={onScroll}
        data-testid="chat-thread-scroll"
      >
        {!showFeed && viewStatus === 'loading' ? <ThreadPlaceholder /> : null}
        {!showFeed && viewStatus === 'error' ? (
          // Keep the decorative skeleton from extending the scroll height behind the retry.
          <div
            className={cn(
              'pointer-events-none absolute inset-0 overflow-hidden py-4 lg:px-6',
              compactWeb ? 'px-4 md:px-6' : 'px-3 md:px-5',
            )}
          >
            <ThreadPlaceholder decorative />
          </div>
        ) : null}

        {viewStatus === 'error' ? (
          <RetryPanel
            message={viewError ?? 'Не удалось загрузить сообщения. Повторите попытку.'}
            onRetry={() => void loadInitial()}
            overlay={!showFeed}
            compactStyle
            className={!showFeed ? 'items-center-safe overflow-y-auto py-2' : undefined}
          />
        ) : null}

        {viewStatus === 'empty' && messages.length === 0 && !accessBlocked && minimalEmptyThread ? (
          <p className="absolute inset-0 grid place-items-center px-6 text-center text-sm text-muted-foreground">
            Напишите первое сообщение
          </p>
        ) : null}

        {viewStatus === 'empty' &&
        messages.length === 0 &&
        !accessBlocked &&
        !minimalEmptyThread ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <span
              aria-hidden
              className="inline-flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground"
            >
              <MessageCircle className="size-7" />
            </span>
            <div className="space-y-1">
              <p className="text-base font-semibold">Напишите первое сообщение</p>
              <p className="text-sm text-muted-foreground">Сообщения появятся в этом окне</p>
            </div>
          </div>
        ) : null}

        {loadingOlder ? (
          <p className="pb-3 text-center text-xs text-muted-foreground" role="status">
            Загрузка истории…
          </p>
        ) : null}

        {historyError && viewStatus === 'ready' ? (
          <p className="pb-3 text-center text-xs text-destructive" role="status">
            {historyError}
          </p>
        ) : null}

        {showNewMessagesChip && !accessBlocked ? (
          <div
            className={cn(
              'sticky top-0 z-10 mb-3 flex justify-center',
              !androidPilot &&
                'max-lg:pointer-events-none max-lg:top-[calc(100%-3.25rem)] max-lg:mb-0 max-lg:h-0 max-lg:justify-end',
            )}
          >
            <button
              type="button"
              className={cn(
                'rounded-full border border-border bg-card px-3 py-1 text-xs font-medium shadow-sm',
                !androidPilot &&
                  'max-lg:pointer-events-auto max-lg:inline-flex max-lg:size-11 max-lg:shrink-0 max-lg:items-center max-lg:justify-center max-lg:p-0 max-lg:text-[#38BDF8]',
              )}
              aria-label="Новые сообщения"
              onClick={jumpToNewMessages}
            >
              {androidPilot ? (
                'Новые сообщения'
              ) : (
                <>
                  <span className="max-lg:hidden">Новые сообщения</span>
                  <ArrowDown className="size-5 lg:hidden" aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        ) : null}

        <ul className={cn('flex flex-col', !compactWeb && 'gap-2')}>
          {/* После revoke (accessBlocked) ленту не рисуем; при временной ошибке уже открытый чат оставляем. */}
          {showFeed &&
            viewStatus !== 'loading' &&
            messages.flatMap((message, index) => {
              const day = message.createdAt
                ? formatChatDay(message.createdAt, today, yesterday)
                : ''
              const isMediaGallery = areMessageAttachmentsMedia(message.attachments)
              const isPhotoGallery = areMessageAttachmentsPhotos(message.attachments)
              // Apply the compact text mockups without restyling existing photo tiles,
              // including pending/manual tiles and photos mixed with other files.
              const preservePhotoLayout = compactWeb && hasRasterAttachment(message)
              const compactTextStyle = compactWeb && !preservePhotoLayout
              const hasCaption = Boolean(isPhotoGallery ? message.body.trim() : message.body)
              const hasPhotoTimeOverlay =
                isPhotoGallery &&
                !hasCaption &&
                message.status !== 'failed' &&
                !message.attachments?.some(({ id }) => attachmentDownload.errors.has(id))
              const startsDay = day !== '' && day !== previousDay
              if (day) previousDay = day
              // The local queue timestamp is presentation only; ACK/history still owns
              // canonical time and date grouping.
              const displayTime =
                message.createdAt ?? (compactTextStyle ? message.queuedAt : undefined)
              const clock = displayTime ? formatChatMessageTime(displayTime) : ''
              const pilotListTime =
                androidPilot && message.createdAt
                  ? formatChatListTime(message.createdAt, today)
                  : clock
              const hasCompactRetry =
                !androidPilot &&
                !readOnlyPreview &&
                message.status === 'failed' &&
                message.errorCode !== 'attachment_unavailable' &&
                !message.attachments?.length
              const retryPanelOpen = hasCompactRetry && openFailedRetryKey === message.key
              const selectable = Boolean(compactActions && message.id && accessToken)
              const actionsActive = selectable && activeActionId === message.id
              const activateActions = () => {
                if (selectable && message.id) {
                  setActionSelection({ identity: searchIdentity, id: message.id })
                }
              }
              const menuBeforeBubble = message.mine === compactWeb
              const messageMenu =
                !readOnlyPreview && message.id && accessToken && (!compactWeb || actionsActive) ? (
                  <MessageLaterMenu
                    accessToken={accessToken}
                    chatId={chatId}
                    messageId={message.id}
                    align={menuBeforeBubble ? 'start' : 'end'}
                    compactPill={compactWeb}
                  />
                ) : null
              const highlight =
                highlightedMessage && message.id === highlightedMessage.messageId
                  ? highlightedMessage.source
                  : null
              const isNewBoundary =
                newMessagesBoundary?.identity === searchIdentity &&
                newMessagesBoundary.id === message.id
              const previous = messages[index - 1]
              const compactGap =
                compactWeb && previous && !startsDay && !isNewBoundary
                  ? preservePhotoLayout || hasRasterAttachment(previous)
                    ? 'mt-2'
                    : previous.senderId === message.senderId
                      ? 'mt-1'
                      : 'mt-4'
                  : undefined
              const compactFocus = compactTextStyle && (actionsActive || highlight === 'later')
              return [
                startsDay && (
                  <li
                    key={`day:${message.key}`}
                    className={cn(
                      'justify-center',
                      androidPilot ? 'my-1 hidden lg:flex' : 'flex',
                      compactWeb ? 'mb-2' : 'my-1',
                      compactWeb && previous && 'mt-4',
                    )}
                  >
                    <span
                      className={cn(
                        'rounded-full bg-muted text-xs text-muted-foreground',
                        compactWeb ? 'inline-flex h-6 items-center px-2' : 'px-2 py-0.5',
                      )}
                    >
                      {day}
                    </span>
                  </li>
                ),
                isNewBoundary && (
                  <li
                    key={`new:${message.key}`}
                    className={cn('lg:hidden', compactWeb ? 'mx-2 my-3' : 'mx-3 my-1')}
                  >
                    <div
                      ref={newMessagesDividerRef}
                      role="separator"
                      aria-label="Новые сообщения"
                      className="flex items-center gap-2 whitespace-nowrap text-xs/4 text-[#38BDF8] before:h-px before:flex-1 before:bg-[#38BDF8]/50 after:h-px after:flex-1 after:bg-[#38BDF8]/50"
                    >
                      Новые сообщения
                    </div>
                  </li>
                ),
                <li
                  key={message.key}
                  ref={(node) => {
                    bindMessageNode(message, node)
                    if (actionsActive) activeActionRowRef.current = node
                  }}
                  data-seq={message.seq}
                  data-message-id={message.id}
                  data-highlighted={highlight ? 'true' : undefined}
                  data-message-actions-active={actionsActive || undefined}
                  tabIndex={selectable ? 0 : undefined}
                  onFocus={
                    selectable
                      ? (event) => {
                          if (event.target === event.currentTarget) activateActions()
                        }
                      : undefined
                  }
                  onKeyDown={
                    selectable
                      ? (event) => {
                          if (event.target !== event.currentTarget) return
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            activateActions()
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    'group/bubble flex items-end gap-1',
                    compactGap,
                    preservePhotoLayout && '-mx-1',
                    message.mine ? 'justify-end' : 'justify-start',
                    message.mine &&
                      message.status === 'sending' &&
                      'animate-in fade-in slide-in-from-bottom-1 duration-200',
                  )}
                >
                  {menuBeforeBubble ? messageMenu : null}
                  <div
                    data-photo-bubble={isPhotoGallery || undefined}
                    data-message-action-surface={selectable || undefined}
                    onClick={
                      selectable
                        ? (event) => {
                            const target = event.target
                            if (
                              !(target instanceof Element) ||
                              target.closest(
                                'a,button,input,textarea,select,[role="button"],[contenteditable]',
                              ) ||
                              window.getSelection()?.toString()
                            )
                              return
                            activateActions()
                          }
                        : undefined
                    }
                    className={cn(
                      'flex min-w-0 max-w-[min(100%,480px)] flex-col',
                      compactTextStyle ? 'text-base/6' : 'text-sm',
                      isPhotoGallery
                        ? 'relative w-[480px] overflow-hidden'
                        : 'gap-2 pt-3 pr-4 pb-1 pl-4',
                      message.attachments?.length && 'max-w-[min(88%,480px)]',
                      getBubbleCornerClasses(messages, index),
                      startsDay && (message.mine ? 'lg:rounded-tr-[16px]' : 'lg:rounded-tl-[16px]'),
                      message.mine ? 'lg:rounded-br-[2px]' : 'lg:rounded-bl-[2px]',
                      'text-foreground',
                      !isPhotoGallery && 'border',
                      highlight === 'search'
                        ? [
                            // A search hit is a solid fill, without the normal border or glow.
                            'border-transparent shadow-none transition-none dark:text-slate-900',
                            message.mine ? 'bg-[#B2E8EC]' : 'bg-[#E2E8F0]',
                          ]
                        : [
                            'transition-[box-shadow] duration-1000 ease-out motion-reduce:transition-none',
                            !compactWeb &&
                              'group-has-[button[aria-haspopup=menu][aria-expanded=true]]/bubble:outline-2 group-has-[button[aria-haspopup=menu][aria-expanded=true]]/bubble:outline-primary',
                            message.mine
                              ? 'border-[#A5E8F0] bg-gradient-to-b from-[#E0F7F9] to-[#D1F2F4] shadow-[0_4px_12px_rgba(56,189,248,0.15)]'
                              : 'border-border bg-card shadow-[0_1px_3px_rgba(0,0,0,0.04)]',
                          ],
                      message.status === 'failed' &&
                        !isMediaGallery &&
                        (hasCompactRetry
                          ? 'lg:ring-2 lg:ring-destructive/60'
                          : 'ring-2 ring-destructive/60'),
                      hasCompactRetry && 'max-lg:relative',
                      retryPanelOpen && 'max-lg:mb-6',
                      message.status === 'sending' && 'opacity-80',
                      highlight === 'later' && !compactTextStyle && 'ring-2 ring-primary',
                      actionsActive && preservePhotoLayout && 'outline-1 outline-[#B2E8EC]',
                      compactFocus &&
                        'outline-1 outline-[#B2E8EC] shadow-[0_2px_8px_rgba(56,189,248,0.12)]',
                    )}
                  >
                    {message.attachments?.length ? (
                      <MessageAttachments
                        attachments={message.attachments}
                        scrollRoot={listRef}
                        caption={message.body}
                        mine={message.mine}
                        sendFailed={message.status === 'failed'}
                        preview={
                          message.id && message.status !== 'failed' && message.status !== 'sending'
                            ? attachmentPreview
                            : undefined
                        }
                        onDownload={
                          message.id && message.status !== 'failed' && accessToken
                            ? (file) => void attachmentDownload.download(file)
                            : undefined
                        }
                        downloadingIds={attachmentDownload.downloadingIds}
                        errors={attachmentDownload.errors}
                      />
                    ) : null}
                    {hasCaption ? (
                      <p
                        className={cn(
                          'whitespace-pre-wrap break-words',
                          isPhotoGallery && 'px-4 pt-3',
                        )}
                      >
                        {message.body}
                      </p>
                    ) : null}
                    <div
                      className={cn(
                        'flex items-center justify-end gap-1.5 text-[11px]',
                        hasPhotoTimeOverlay
                          ? 'pointer-events-none absolute right-2 bottom-2 z-10 rounded-full bg-black/70 px-2 py-0.5 text-white'
                          : [
                              compactTextStyle ? 'text-[#94A3B8]' : 'text-muted-foreground',
                              isPhotoGallery ? 'px-3 pt-1 pb-1' : 'lg:-mr-1',
                              highlight === 'search' && 'dark:text-slate-600',
                            ],
                      )}
                    >
                      {displayTime &&
                      clock &&
                      (compactTextStyle || message.status !== 'sending') ? (
                        <time dateTime={displayTime}>
                          {pilotListTime === clock ? (
                            clock
                          ) : (
                            <>
                              <span className="lg:hidden">{pilotListTime}</span>
                              <span className="hidden lg:inline">{clock}</span>
                            </>
                          )}
                        </time>
                      ) : null}
                      {hasCompactRetry ? (
                        <>
                          <span className="hidden lg:contents">
                            <StatusLabel status="failed" />
                          </span>
                          <button
                            ref={retryPanelOpen ? failedRetryTriggerRef : undefined}
                            type="button"
                            data-send-retry
                            aria-label="Ошибка отправки"
                            aria-expanded={retryPanelOpen}
                            aria-controls={retryPanelOpen ? failedRetryLabel : undefined}
                            className="relative inline-flex size-3 shrink-0 items-center justify-center rounded-full text-destructive before:absolute before:-inset-2 focus-visible:outline-2 focus-visible:outline-offset-2 lg:hidden"
                            onClick={() =>
                              setFailedRetryState(
                                retryPanelOpen
                                  ? null
                                  : { identity: searchIdentity, key: message.key },
                              )
                            }
                          >
                            <CircleAlert className="size-3" aria-hidden="true" />
                          </button>
                        </>
                      ) : message.mine ? (
                        <StatusLabel status={message.status} compact={compactTextStyle} />
                      ) : null}
                      {!readOnlyPreview &&
                      message.status === 'failed' &&
                      message.errorCode === 'attachment_unavailable' ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-destructive underline-offset-2 hover:underline"
                          onClick={() =>
                            openAttachments(
                              message.attachments?.length &&
                                message.attachments.every((file) =>
                                  file.media_type.startsWith('image/'),
                                )
                                ? 'media'
                                : 'file',
                              message,
                            )
                          }
                          disabled={!canAttach}
                        >
                          <RotateCcw className="size-3" aria-hidden="true" />
                          Выбрать вложения заново
                        </button>
                      ) : !readOnlyPreview && message.status === 'failed' ? (
                        <button
                          type="button"
                          id={retryPanelOpen ? failedRetryLabel : undefined}
                          ref={retryPanelOpen ? failedRetryPanelRef : undefined}
                          data-send-retry={hasCompactRetry || undefined}
                          className={cn(
                            'inline-flex items-center gap-1 underline-offset-2 hover:underline',
                            hasCompactRetry && [
                              retryPanelOpen ? 'max-lg:flex' : 'max-lg:hidden',
                              'max-lg:absolute max-lg:top-[calc(100%-5px)] max-lg:right-2 max-lg:z-10 max-lg:h-7 max-lg:w-[min(180px,calc(100vw-32px))] max-lg:justify-start max-lg:gap-2 max-lg:rounded-md max-lg:border max-lg:bg-card max-lg:px-2 max-lg:text-sm/5 max-lg:text-foreground max-lg:shadow-sm max-lg:focus-visible:outline-2',
                            ],
                          )}
                          onClick={() => {
                            if (retryPanelOpen) setFailedRetryState(null)
                            retry(message)
                          }}
                          aria-label="Повторить отправку"
                        >
                          <RotateCcw
                            className={cn(
                              'size-3',
                              hasCompactRetry && 'max-lg:size-4 max-lg:text-muted-foreground',
                            )}
                            aria-hidden="true"
                          />
                          {hasCompactRetry ? (
                            <>
                              <span className="lg:hidden">Повторить отправку</span>
                              <span className="hidden lg:inline">Повторить</span>
                            </>
                          ) : (
                            'Повторить'
                          )}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {!menuBeforeBubble ? messageMenu : null}
                </li>,
              ]
            })}
        </ul>

        {loadingNewer ? (
          <p className="pt-3 text-center text-xs text-muted-foreground" role="status">
            Загрузка новых сообщений…
          </p>
        ) : null}

        {!readOnlyPreview && latestPageEnd === null && viewStatus === 'ready' ? (
          <div className="flex justify-center pt-3">
            <Button type="button" variant="outline" size="sm" onClick={jumpToLatest}>
              К последним сообщениям
            </Button>
          </div>
        ) : null}
      </div>

      <ChatReminderAnchor />
      {readOnlyPreview && compactLaterPreview ? (
        !accessBlocked && viewStatus === 'ready' ? (
          <footer
            data-slot="compact-later-preview-footer"
            className="flex shrink-0 justify-center bg-background px-4 pt-2 pb-[max(34px,env(safe-area-inset-bottom))] max-md:peer-data-[slot=chat-search-navigation]/search-navigation:hidden md:pb-[max(44px,env(safe-area-inset-bottom))] [@media(max-height:500px)]:pb-3"
          >
            <Link
              to={compactLaterPreview.to}
              state={compactLaterPreview.state}
              className="inline-flex h-11 w-[132px] shrink-0 items-center justify-center rounded-lg bg-gradient-to-b from-[#68E2DD] to-[#4DD4DE] text-sm font-medium text-slate-950 hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              Открыть чат
            </Link>
          </footer>
        ) : null
      ) : (
        <form
          onSubmit={send}
          // Figma: 44 px controls on compact layouts, 40 px on desktop.
          className={cn(
            // Figma Composer mobile 477:53301 / tablet 477:53791: высота 64, поле и кнопка 44
            'flex shrink-0 items-center gap-3 bg-background px-4 py-2.5 max-md:peer-data-[slot=chat-search-navigation]/search-navigation:hidden md:px-6 lg:relative lg:z-10 lg:h-(--chat-composer-height) lg:py-4',
            feedOverlapsComposer &&
              composerOverFeed &&
              'lg:bg-background/70 lg:backdrop-blur-md lg:backdrop-saturate-50',
          )}
        >
          <label htmlFor={composerId} className="sr-only">
            Сообщение
          </label>
          {/* Keep the composer at 44 px on compact layouts and 40 px on desktop. */}
          <div
            className={cn(
              'flex h-11 min-w-0 flex-1 items-center rounded-lg border border-border bg-card focus-within:border-[#94A3B8] lg:h-10',
              compactLoadingComposer &&
                'bg-[#EDF1F6] px-3 [&_.attachment-clip]:hidden! dark:bg-muted',
            )}
          >
            <AttachmentPicker
              key={searchIdentity}
              disabled={!canAttach}
              kind={picker?.kind ?? null}
              files={attachmentDraft.files}
              loadingLimits={attachmentDraft.loadingLimits}
              limitsError={attachmentDraft.limitsError}
              validationError={
                picker?.sendError ??
                attachmentDraft.validationError ??
                attachmentDraft.selectionError ??
                (attachmentLimits && !attachmentLimits.uploads_enabled
                  ? 'Загрузка новых файлов временно отключена'
                  : null)
              }
              totalBytes={attachmentDraft.totalBytes}
              accept={acceptedAttachmentTypes}
              mediaLabel="Фото"
              limitDescription={attachmentLimitDescription}
              fileLimit={attachmentLimits?.max_files_per_message}
              canSend={
                canAttach &&
                attachmentLimits?.uploads_enabled === true &&
                attachmentDraft.files.length > 0 &&
                !attachmentDraft.validationError &&
                !attachmentDraft.files.some((entry) => entry.status === 'uploading')
              }
              sending={picker?.sending}
              caption={picker?.caption ?? ''}
              maxCaptionLength={MAX_BODY_LENGTH}
              onOpen={openAttachments}
              onPick={attachmentDraft.addFiles}
              onRemove={attachmentDraft.removeFile}
              onRetry={(key) => void attachmentDraft.retryFile(key)}
              onRetryLimits={() => void attachmentDraft.loadLimits()}
              onCaptionChange={(caption) => {
                setPickerState((current) =>
                  current ? { ...current, caption, sendError: null } : null,
                )
              }}
              onSend={() => void sendAttachments()}
              onClose={closeAttachments}
            />
            <Input
              id={composerId}
              value={draft}
              onChange={(event) => {
                const value = event.target.value
                setDraft(value)
                setSendError(null)
                if (!accessBlocked) client?.setTyping(chatId, Boolean(value.trim()))
              }}
              onBlur={() => client?.setTyping(chatId, false)}
              placeholder="Сообщение"
              maxLength={MAX_BODY_LENGTH}
              autoComplete="off"
              className={cn(
                'h-full min-h-0 min-w-0 flex-1 border-0 bg-transparent py-0 pr-3 pl-1 shadow-none focus:ring-0 focus-visible:ring-0 focus-visible:ring-offset-0 dark:bg-transparent',
                compactWeb && 'text-base md:text-base placeholder:text-[#94A3B8]',
              )}
              aria-invalid={Boolean(sendError)}
            />
          </div>
          <Button
            type="submit"
            size="icon"
            // Active: brand cyan + glow; idle: pale circle + muted arrow
            className={cn(
              'size-11 shrink-0 rounded-full border-0 shadow-none disabled:opacity-100 lg:size-10',
              canSend
                ? [
                    'text-white shadow-[0_4px_16px_color-mix(in_oklab,var(--brand-button-to)_55%,transparent)] hover:opacity-95',
                    compactWeb
                      ? 'bg-linear-to-b from-[var(--brand-button-from)] to-[var(--brand-button-to)]'
                      : 'bg-[var(--brand-button-to)] bg-none from-transparent to-transparent',
                  ]
                : 'bg-border bg-none from-transparent to-transparent text-[#8fa0b0]',
            )}
            disabled={!canSend}
            aria-label="Отправить"
          >
            <ArrowUp className="size-5" strokeWidth={canSend ? 2.5 : 2} />
          </Button>
        </form>
      )}
      {sendError ? (
        <p className="px-4 pb-2 text-xs text-destructive" role="alert">
          {sendError}
        </p>
      ) : null}
    </section>
  )
}

function getScrollDistanceFromBottom(list: HTMLDivElement): number {
  return list.scrollHeight - list.scrollTop - list.clientHeight
}

function getComposerOverlap(list: HTMLDivElement): number {
  // The composer covers the negative bottom margin on desktop.
  return Math.min(0, Number.parseFloat(getComputedStyle(list).marginBottom) || 0)
}

function ChatReminderAnchor() {
  const registerAnchor = useOptionalLaterReminders()?.setChatReminderAnchor
  const anchorRef = useCallback(
    (element: HTMLDivElement | null) => {
      registerAnchor?.(element)
    },
    [registerAnchor],
  )
  return registerAnchor ? <div ref={anchorRef} className="relative shrink-0" /> : null
}

function hasRasterAttachment(message: ThreadMessage): boolean {
  return message.attachments?.some(({ media_type }) => attachmentRasterType(media_type)) ?? false
}

function getBubbleCornerClasses(messages: readonly ThreadMessage[], index: number): string {
  const message = messages[index]
  if (!message) return ''

  const sameSenderBefore = messages[index - 1]?.mine === message.mine
  const sameSenderAfter = messages[index + 1]?.mine === message.mine

  return message.mine
    ? cn(
        'rounded-tl-[16px] rounded-bl-[16px]',
        sameSenderBefore ? 'rounded-tr-[4px]' : 'rounded-tr-[16px]',
        sameSenderAfter
          ? 'rounded-br-[4px]'
          : sameSenderBefore
            ? 'rounded-br-[16px]'
            : 'rounded-br-[4px]',
      )
    : cn(
        'rounded-tr-[16px] rounded-br-[16px]',
        sameSenderBefore ? 'rounded-tl-[4px]' : 'rounded-tl-[16px]',
        sameSenderBefore && !sameSenderAfter ? 'rounded-bl-[16px]' : 'rounded-bl-[4px]',
      )
}

function StatusLabel({
  status,
  compact = false,
}: {
  status: ThreadMessage['status']
  compact?: boolean
}) {
  if (status === 'sending') {
    return (
      <span className="inline-flex items-center gap-1" title="Отправляется">
        <LoaderCircle
          className={cn('size-3 animate-spin', compact && 'text-[#38BDF8]')}
          aria-hidden
        />
        <span className="sr-only">отправляется</span>
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1" title="Ошибка">
        <CircleAlert className="size-3" aria-hidden />
        <span className="sr-only">ошибка</span>
      </span>
    )
  }
  if (status === 'sent') {
    return (
      <span className="inline-flex items-center gap-1" title="Отправлено">
        <Check className="size-3" aria-hidden />
        <span className="sr-only">отправлено</span>
      </span>
    )
  }
  if (status === 'delivered' || status === 'read') {
    const label = status === 'read' ? 'Просмотрено' : 'Доставлено'
    return (
      <span className="inline-flex items-center gap-1" title={label}>
        <CheckCheck className={cn('size-3', status === 'read' && 'text-[#32b9e8]')} aria-hidden />
        <span className="sr-only">{label.toLowerCase()}</span>
      </span>
    )
  }
  return null
}
