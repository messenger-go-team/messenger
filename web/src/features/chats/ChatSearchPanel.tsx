import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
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
import { cn } from '@/lib/utils'

const SEARCH_DEBOUNCE_MS = 300
const SEARCH_PAGE_SIZE = 100
const MAX_QUERY_LENGTH = 256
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
          : (window.matchMedia?.('(max-width: 579px)').matches ?? false)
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

  return (
    <div
      className="relative z-20 shrink-0 border-b border-border bg-background"
      data-testid="chat-search-panel"
      role="search"
    >
      <div className="flex items-center gap-2 px-3 py-4 md:px-5 lg:px-6">
        <div className="hidden items-center gap-1 md:flex">
          <button
            type="button"
            onClick={previous}
            disabled={!results.length}
            aria-label="Предыдущее совпадение"
            className="inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent disabled:opacity-40"
          >
            <ChevronUp className="size-5" />
          </button>
          <button
            type="button"
            onClick={next}
            disabled={
              !results.length || (loadingMore && hasMore && currentIndex === results.length - 1)
            }
            aria-label="Следующее совпадение"
            className="inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent disabled:opacity-40"
          >
            <ChevronDown className="size-5" />
          </button>
        </div>

        <div className="relative min-w-0 flex-1 md:mx-2">
          {status === 'loading' ? (
            <LoaderCircle
              data-testid="chat-search-loading"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground"
              aria-hidden
            />
          ) : (
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
          )}
          <label htmlFor="chat-search-input" className="sr-only">
            Поиск по сообщениям
          </label>
          <Input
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
            className="h-10 pr-24 pl-9"
          />
          {query ? (
            <button
              type="button"
              onClick={clear}
              aria-label="Очистить поиск"
              className="absolute top-1/2 right-14 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
            >
              <X className="size-4" />
            </button>
          ) : null}
          <span
            className="absolute top-1/2 right-3 -translate-y-1/2 text-xs text-muted-foreground"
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
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent"
        >
          <X className="size-5" />
        </button>
      </div>

      {status === 'error' ? (
        <div
          className="flex min-h-11 items-center gap-2 border-t border-border px-4 py-2 text-sm text-foreground md:px-6"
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
          className="flex min-h-11 items-center border-t border-border px-4 py-2 text-sm text-muted-foreground md:px-6"
          data-testid="chat-search-empty"
          role="status"
        >
          Ничего не найдено
        </p>
      ) : null}

      {showResults && status === 'ready' && results.length > 0 ? (
        <div
          className="absolute top-full left-0 right-0 hidden max-h-[min(60vh,24rem)] overflow-y-auto overscroll-contain border-b border-border bg-background shadow-lg md:block"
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
                  'flex w-full items-center gap-3 border-b border-border px-4 py-2 text-left hover:bg-accent md:px-6',
                  currentIndex === index && 'bg-muted',
                )}
              >
                <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--brand-button-to)_35%,white)] text-sm font-medium">
                  {initial}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{author}</span>
                  <span className="block truncate text-sm text-muted-foreground">
                    {message.body}
                  </span>
                </span>
                <time
                  dateTime={message.created_at}
                  className="shrink-0 text-xs text-muted-foreground"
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

      {results.length > 0 ? (
        <div className="fixed right-0 bottom-[calc(72px+env(safe-area-inset-bottom))] left-0 z-30 flex h-[60px] items-center justify-between border-y border-border bg-background px-4 md:hidden">
          <span className="text-sm" data-testid="chat-search-mobile-count" aria-live="polite">
            Найдено {count}
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              onClick={previous}
              aria-label="Предыдущее совпадение"
              className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent"
            >
              <ChevronUp className="size-5" />
            </button>
            <button
              type="button"
              onClick={next}
              disabled={loadingMore && hasMore && currentIndex === results.length - 1}
              aria-label="Следующее совпадение"
              className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent disabled:opacity-40"
            >
              <ChevronDown className="size-5" />
            </button>
          </span>
        </div>
      ) : null}
    </div>
  )
}
