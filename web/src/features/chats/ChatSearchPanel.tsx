import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Delete,
  LoaderCircle,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { ApiError } from '@/api/client'
import { searchChatMessages, type Message } from '@/api/history'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { loadErrorMessage } from '@/features/ui/loadErrorMessage'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { cn } from '@/lib/utils'

const SEARCH_DEBOUNCE_MS = 300
const SEARCH_PAGE_SIZE = 100
const MAX_QUERY_LENGTH = 256
const searchButtonClass =
  'inline-flex shrink-0 items-center justify-center rounded-[8px] text-muted-foreground enabled:hover:bg-background enabled:active:bg-border disabled:opacity-40 dark:enabled:hover:bg-muted'
const searchResultDateFormat = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
})

type SearchStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error'

interface ChatSearchPanelProps {
  chatId: string
  accessToken: string | null
  currentUserId: string
  currentUsername: string
  peerUsername: string
  /** Открыть найденное сообщение через окно контекста History. */
  onOpenMessage: (messageId: string) => void
  onAccessDenied: () => void
  onClose: () => void
}

/** Поиск по истории открытого личного чата с переходом через History Context. */
export function ChatSearchPanel({
  chatId,
  accessToken,
  currentUserId,
  currentUsername,
  peerUsername,
  onOpenMessage,
  onAccessDenied,
  onClose,
}: ChatSearchPanelProps) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<SearchStatus>('idle')
  const [results, setResults] = useState<readonly Message[]>([])
  const [currentIndex, setCurrentIndex] = useState(0)
  const [showResults, setShowResults] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const requestIdRef = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const cursorRef = useRef<number | null>(null)
  const debounceRef = useRef<number | null>(null)
  const mountedRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const selectedMessageIdRef = useRef<string | null>(null)
  /** Токен в ref: runSearch читает актуальный токен без пересоздания колбэков на ротации (~14 мин). */
  const accessTokenRef = useRef(accessToken)
  useEffect(() => {
    accessTokenRef.current = accessToken
  }, [accessToken])

  const runSearch = useCallback(
    async (text: string, append: boolean, navigateToFirstAppended = false) => {
      const token = accessTokenRef.current
      if (!token) return
      const trimmed = text.trim()
      if (!trimmed) return

      const requestId = ++requestIdRef.current
      const navigationFromMessageId = navigateToFirstAppended ? selectedMessageIdRef.current : null
      controllerRef.current?.abort()
      const controller = new AbortController()
      controllerRef.current = controller
      const afterSeq = append ? (cursorRef.current ?? 0) : undefined

      if (append) setLoadingMore(true)
      else setStatus('loading')
      setError(null)

      try {
        const page = await searchChatMessages(chatId, trimmed, token, {
          afterSeq,
          limit: SEARCH_PAGE_SIZE,
          signal: controller.signal,
        })
        if (requestId !== requestIdRef.current) return

        // Append берёт актуальный список через функциональный update: опираться на замыкание
        // `results` нельзя, иначе при рефакторинге легко потерять промежуточную страницу.
        setResults((previous) => {
          const next = append ? [...previous, ...page.messages] : page.messages
          return next
        })
        const nextResultsCount = (append ? results.length : 0) + page.messages.length
        const navigationIntentCurrent =
          append &&
          navigateToFirstAppended &&
          selectedMessageIdRef.current === navigationFromMessageId
        cursorRef.current = page.next_after_seq
        if (!append) {
          setCurrentIndex(0)
          setShowResults(true)
          selectedMessageIdRef.current = page.messages[0]?.id ?? null
        } else if (navigationIntentCurrent) {
          // Навигация на первую догруженную запись: индекс считаем до обновления state.
          setCurrentIndex(results.length)
          setShowResults(false)
          selectedMessageIdRef.current = page.messages[0]?.id ?? null
        }
        setHasMore(page.has_more)
        setStatus(nextResultsCount === 0 ? 'empty' : 'ready')
        const firstMessage = page.messages[0]
        const shouldNavigate = append
          ? navigationIntentCurrent
          : (window.matchMedia?.(`(width < ${BREAKPOINTS.tablet}px)`).matches ?? false)
        if (firstMessage && shouldNavigate) {
          onOpenMessage(firstMessage.id)
        }
      } catch (err) {
        if (controller.signal.aborted || requestId !== requestIdRef.current) return
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
          if (mountedRef.current) onAccessDenied()
          return
        }
        if (err instanceof ApiError && err.code === 'network_error') {
          setError(loadErrorMessage(err, 'Ошибка поиска. Обновите страницу.'))
        } else {
          setError('Ошибка поиска. Обновите страницу.')
        }
        setStatus('error')
      } finally {
        if (requestId === requestIdRef.current) {
          setLoadingMore(false)
          controllerRef.current = null
        }
      }
    },
    [chatId, onAccessDenied, onOpenMessage, results.length],
  )

  const onQueryChange = useCallback(
    (value: string) => {
      const bounded = [...value].slice(0, MAX_QUERY_LENGTH).join('')
      setQuery(bounded)
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
      requestIdRef.current += 1
      controllerRef.current?.abort()
      controllerRef.current = null
      setResults([])
      setCurrentIndex(0)
      setShowResults(true)
      selectedMessageIdRef.current = null
      setHasMore(false)
      setLoadingMore(false)
      cursorRef.current = null
      setError(null)

      if (!bounded.trim()) {
        setStatus('idle')
        return
      }

      setStatus('loading')
      debounceRef.current = window.setTimeout(() => {
        void runSearch(bounded, false)
      }, SEARCH_DEBOUNCE_MS)
    },
    [runSearch],
  )

  const clear = useCallback(() => {
    onQueryChange('')
    inputRef.current?.focus()
  }, [onQueryChange])

  const retry = useCallback(() => {
    void runSearch(query, false)
  }, [query, runSearch])

  const selectResult = useCallback(
    (index: number) => {
      const result = results[index]
      if (!result) return
      setCurrentIndex(index)
      setShowResults(false)
      selectedMessageIdRef.current = result.id
      onOpenMessage(result.id)
    },
    [onOpenMessage, results],
  )

  const previous = useCallback(() => {
    if (results.length === 0) return
    selectResult(currentIndex === 0 ? results.length - 1 : currentIndex - 1)
  }, [currentIndex, results.length, selectResult])

  const next = useCallback(() => {
    if (results.length === 0) return
    if (currentIndex < results.length - 1) {
      selectResult(currentIndex + 1)
    } else if (hasMore) {
      if (!loadingMore) void runSearch(query, true, true)
    } else {
      selectResult(0)
    }
  }, [currentIndex, hasMore, loadingMore, query, results.length, runSearch, selectResult])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        if (event.shiftKey) previous()
        else next()
      } else if (event.key === 'Escape') {
        onClose()
      }
    },
    [next, onClose, previous],
  )

  /** Сброс результатов и курсора (набранный запрос не трогаем); при непустом запросе поднимает статус. */
  const resetResults = useCallback((nextStatus: SearchStatus = 'idle') => {
    requestIdRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    setResults([])
    setCurrentIndex(0)
    setShowResults(true)
    selectedMessageIdRef.current = null
    setHasMore(false)
    setLoadingMore(false)
    cursorRef.current = null
    setError(null)
    setStatus(nextStatus)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
      requestIdRef.current += 1
      controllerRef.current?.abort()
    }
  }, [])

  // Ротация access-токена: сбрасываем результаты и курсор и сразу перезапускаем поиск
  // новым токеном, сохраняя набранный запрос (панель больше не перемонтируется).
  const prevTokenRef = useRef(accessToken)
  useEffect(() => {
    if (prevTokenRef.current === accessToken) return
    prevTokenRef.current = accessToken
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
    const trimmed = query.trim()
    resetResults(trimmed && accessToken ? 'loading' : 'idle')
    if (!trimmed || !accessToken) return
    // Перезапуск выполняется после завершения эффекта ротации токена.
    debounceRef.current = window.setTimeout(() => void runSearch(trimmed, false), 0)
  }, [accessToken, query, resetResults, runSearch])

  const count = results.length ? `${currentIndex + 1}/${results.length}${hasMore ? '+' : ''}` : ''
  const navigationButtons = (
    <>
      <button
        type="button"
        onClick={previous}
        disabled={!results.length}
        aria-label="Предыдущее совпадение"
        className={cn(searchButtonClass, 'size-11 md:size-8')}
      >
        <ChevronUp className="size-4" aria-hidden />
      </button>
      <button
        type="button"
        onClick={next}
        disabled={
          !results.length || (loadingMore && hasMore && currentIndex === results.length - 1)
        }
        aria-label="Следующее совпадение"
        className={cn(searchButtonClass, 'size-11 md:size-8')}
      >
        <ChevronDown className="size-4" aria-hidden />
      </button>
    </>
  )

  return (
    <>
      <div
        className="relative z-20 shrink-0 border-b border-border bg-card"
        data-testid="chat-search-panel"
        role="search"
      >
        <div className="flex h-[71px] items-center gap-4 pr-3 pl-7 md:pr-5 md:pl-8 lg:pr-6 lg:pl-10">
          <div className="hidden items-center gap-2 md:flex">{navigationButtons}</div>
          <div
            className={cn(
              'flex h-11 min-w-0 flex-1 items-center gap-2 rounded-[8px] border bg-card pr-2 pl-4 transition-[border-color,box-shadow] has-[input:focus]:border-ring has-[input:focus]:ring-2 has-[input:focus]:ring-ring/15 md:pr-4 lg:h-10',
              query ? 'border-[#94A3B8] dark:border-muted-foreground' : 'border-input',
            )}
          >
            {status === 'loading' ? (
              <LoaderCircle
                data-testid="chat-search-loading"
                className="size-5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                aria-hidden
              />
            ) : (
              <Search className="size-5 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <label htmlFor="chat-search-input" className="sr-only">
              Поиск по сообщениям
            </label>
            <Input
              ref={inputRef}
              id="chat-search-input"
              data-testid="chat-search-input"
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onFocus={() => setShowResults(true)}
              onKeyDown={handleKeyDown}
              placeholder="найти"
              // maxLength режет по UTF-16 code units, сервер ограничивает 256 code points;
              // onQueryChange дополнительно ограничивает срез по code points.
              maxLength={MAX_QUERY_LENGTH}
              autoComplete="off"
              autoFocus
              className="h-full flex-1 border-0 bg-transparent p-0 focus-visible:ring-0 md:text-base lg:text-sm dark:bg-transparent"
            />
            {query ? (
              <button
                type="button"
                onClick={clear}
                onMouseDown={(event) => event.preventDefault()}
                aria-label="Очистить поиск"
                className={cn(searchButtonClass, 'size-8 md:size-6')}
              >
                <Delete className="size-[18px]" aria-hidden />
              </button>
            ) : null}
            <span
              className="hidden shrink-0 text-xs tabular-nums text-muted-foreground empty:hidden md:block"
              aria-live="polite"
              data-testid="chat-search-count"
            >
              {count}
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть поиск"
            className={cn(searchButtonClass, 'size-11')}
          >
            <X className="size-6" strokeWidth={1.5} aria-hidden />
          </button>
        </div>

        {status === 'error' ? (
          <div
            className="flex min-h-12 items-center gap-2 border-t border-border px-4 py-2 text-foreground md:min-h-11 md:px-6 md:text-sm"
            data-testid="chat-search-error"
            role="alert"
          >
            <AlertCircle className="size-4 shrink-0 text-destructive" aria-hidden />
            <span className="flex-1">{error ?? 'Ошибка поиска. Обновите страницу.'}</span>
            <Button type="button" variant="ghost" size="sm" onClick={retry}>
              <RotateCcw className="size-3.5" aria-hidden />
              Повторить
            </Button>
          </div>
        ) : null}

        {status === 'empty' ? (
          <p
            className="flex min-h-12 items-center border-t border-border px-4 py-2 text-muted-foreground md:min-h-11 md:px-6 md:text-sm"
            data-testid="chat-search-empty"
            role="status"
          >
            Ничего не найдено
          </p>
        ) : null}

        {showResults && status === 'ready' && results.length > 0 ? (
          <div
            className="absolute inset-x-0 top-full hidden max-h-[min(60vh,15rem)] overflow-y-auto overscroll-contain border-b border-border bg-card md:block"
            data-testid="chat-search-results"
            role="listbox"
            aria-label="Результаты поиска"
          >
            {results.map((message, index) => {
              const author = message.sender_id === currentUserId ? currentUsername : peerUsername
              const initial = author.trim().charAt(0).toUpperCase() || '?'
              return (
                <button
                  key={message.id}
                  type="button"
                  data-search-message-id={message.id}
                  onClick={() => selectResult(index)}
                  aria-selected={currentIndex === index}
                  role="option"
                  className={cn(
                    'flex w-full items-center gap-3 border-b border-border px-6 py-2 text-left',
                    currentIndex === index ? 'bg-border' : 'hover:bg-muted active:bg-border',
                  )}
                >
                  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[#B2E8EC] text-xs font-medium text-slate-900">
                    {initial}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate font-medium">{author}</span>
                    <span className="truncate">{message.body}</span>
                  </span>
                  <time
                    dateTime={message.created_at}
                    className="shrink-0 text-sm text-muted-foreground"
                  >
                    {searchResultDateFormat.format(new Date(message.created_at))}
                  </time>
                </button>
              )
            })}
            {hasMore ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void runSearch(query, true)}
                disabled={loadingMore}
                className="w-full"
                data-testid="chat-search-more"
              >
                {loadingMore ? 'Загружаем…' : 'Показать ещё'}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {status !== 'idle' && status !== 'error' ? (
        <div
          data-slot="chat-search-navigation"
          className="peer/search-navigation order-last flex h-[60px] shrink-0 items-center justify-between border-t border-border bg-card px-4 md:hidden"
        >
          <span data-testid="chat-search-mobile-count" aria-live="polite">
            {count ? `Найдено ${count}` : ''}
          </span>
          <span className="flex items-center gap-2" onMouseDown={(event) => event.preventDefault()}>
            {navigationButtons}
          </span>
        </div>
      ) : null}
    </>
  )
}
