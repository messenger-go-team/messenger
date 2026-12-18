import { isAndroidTwa } from '@/android/twa'
import { useTwaBack } from '@/android/useTwaBack'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Dialog } from '@base-ui/react/dialog'
import { ChevronDown, ChevronUp, PartyPopper, X } from 'lucide-react'
import { ApiError } from '@/api/client'
import { completeLater, rescheduleLater, type LaterEntry, type LaterStatus } from '@/api/later'
import { AppNav } from '@/components/AppNav'
import { ListSkeleton } from '@/components/ListSkeleton'
import { WorkspacePlaceholder } from '@/components/ScreenPlaceholders'
import { RetryPanel } from '@/components/RetryPanel'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import { ChatThread } from '@/features/chats/ChatThread'
import { useWs } from '@/features/ws/useWs'
import { LaterCard } from '@/features/later/LaterCard'
import { LaterDateTimeFields } from '@/features/later/LaterDateTimeFields'
import { isTodayOrLaterLocalDate, parseLaterDateTime } from '@/features/later/dateInput'
import { toDueAtPayload } from '@/features/later/dueAt'
import { compareLaterEntries } from '@/features/later/laterOrder'
import type { LaterRemindersStatus } from '@/features/later/LaterRemindersStore'
import { useLaterReminders } from '@/features/later/useLaterReminders'
import { useLaterAuthorNames } from '@/features/later/useLaterAuthorNames'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { cn } from '@/lib/utils'

const MESSAGE_UNAVAILABLE = 'Сообщение недоступно'
const RESCHEDULE_GAP = 16
const RESCHEDULE_VIEWPORT_INSET = 8

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404
}

const GROUP_ORDER: LaterStatus[] = ['due', 'scheduled', 'unscheduled']

const GROUP_TITLE: Record<LaterStatus, string> = {
  due: 'Пора вернуться',
  scheduled: 'Отложено',
  unscheduled: 'Без срока',
}

const GROUP_COLOR: Record<LaterStatus, string> = {
  due: 'bg-destructive text-white',
  scheduled: 'bg-[#aee6e8] text-slate-700',
  unscheduled: 'bg-slate-200 text-slate-600',
}

const COMPACT_GROUP_COLOR: Record<LaterStatus, string> = {
  due: 'max-lg:bg-[#F26969]',
  scheduled: 'max-lg:bg-[#B2E8EC] max-lg:text-[#64748B]',
  unscheduled: '',
}

const DESKTOP_QUERY = `(min-width: ${BREAKPOINTS.desktop}px)`

function isDesktop() {
  return window.matchMedia?.(DESKTOP_QUERY).matches ?? true
}

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function valuesFromDueAt(dueAt: string | null, now = new Date()) {
  const source = dueAt ? new Date(dueAt) : now
  const local = Number.isNaN(source.getTime()) ? now : source
  return {
    date: `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`,
    time: `${pad(local.getHours())}:${pad(local.getMinutes())}`,
  }
}

/**
 * Список «Важно» / Later: три группы, перенос срока, Готово, loading/empty/error.
 * Данные приходят из LaterRemindersProvider — единственного владельца GET /later.
 */
export function LaterPage() {
  const { accessToken, isAuthenticated, user } = useAuth()
  const reminders = useLaterReminders()
  const sessionActive = isAuthenticated && Boolean(accessToken)

  // Без сессии прежние записи не показываем ни на один кадр.
  const entries = useMemo(
    () => (sessionActive ? reminders.entries : []),
    [sessionActive, reminders.entries],
  )
  const status = sessionActive ? reminders.status : 'ready'
  const loadError = sessionActive ? reminders.error : null

  return (
    <LaterList
      key={sessionActive ? user?.id : undefined}
      accessToken={sessionActive ? accessToken : null}
      entries={entries}
      status={status}
      loadError={loadError}
    />
  )
}

function LaterList({
  accessToken,
  entries,
  status,
  loadError,
}: {
  accessToken: string | null
  entries: LaterEntry[]
  status: LaterRemindersStatus
  loadError: string | null
}) {
  const { user, logout } = useAuth()
  const androidPilot = isAndroidTwa()
  const location = useLocation()
  const navigate = useNavigate()
  const { chatList } = useWs()
  const selection = accessToken
    ? (
        location.state as {
          laterChat?: { chatId: string; messageId: string; ownerId: string }
        } | null
      )?.laterChat
    : undefined
  const selectedChat = selection?.ownerId === user?.id ? selection : undefined
  const { refresh, removeEntry, replaceEntry } = useLaterReminders()
  const [actionError, setActionError] = useState<string | null>(null)
  const [completingId, setCompletingId] = useState<string | null>(null)
  const [reschedulingId, setReschedulingId] = useState<string | null>(null)
  const [expandedGroups, setExpandedGroups] = useState<Partial<Record<LaterStatus, boolean>>>({})
  const [hasHadEntries, setHasHadEntries] = useState(false)
  const [initiallyExpanded] = useState(isDesktop)
  const [picker, setPicker] = useState({ date: '', time: '' })
  const [rescheduleBusy, setRescheduleBusy] = useState(false)
  const [rescheduleError, setRescheduleError] = useState<string | null>(null)
  const [reschedulePopup, setReschedulePopup] = useState<HTMLDivElement | null>(null)
  useTwaBack(reschedulingId !== null, 60, () => {
    if (!rescheduleBusy) {
      setReschedulingId(null)
      setRescheduleError(null)
    }
  })
  const rescheduleTriggerId = useRef('')
  const headingRef = useRef<HTMLHeadingElement>(null)
  const dateId = useId()
  const dateRef = useRef<HTMLInputElement>(null)
  const timeId = useId()

  const visibleEntries = entries
  const visibleStatus = status
  const visibleError = actionError ?? loadError
  const authorNames = useLaterAuthorNames(
    visibleEntries,
    user?.id,
    accessToken,
    selectedChat?.chatId,
  )
  const selectedPeer = selectedChat
    ? Array.from(authorNames.get(selectedChat.chatId) ?? []).find(([id]) => id !== user?.id)
    : undefined
  const selectedPeerUsername = selectedPeer?.[1]?.username ?? null
  const selectedPeerAvatarVersion = selectedPeer?.[1]?.avatar_version ?? null
  if (visibleEntries.length > 0 && !hasHadEntries) setHasHadEntries(true)
  const showGroups = visibleEntries.length > 0 || hasHadEntries
  const allDone = visibleStatus === 'ready' && hasHadEntries && visibleEntries.length === 0

  useLayoutEffect(() => {
    if (!allDone || !selectedChat) return
    navigate('/later', { replace: true })
    headingRef.current?.focus()
  }, [allDone, navigate, selectedChat])

  const groups = useMemo(() => {
    const map: Record<LaterStatus, LaterEntry[]> = {
      due: [],
      scheduled: [],
      unscheduled: [],
    }
    const sorted = [...visibleEntries].sort(compareLaterEntries)
    for (const entry of sorted) {
      map[entry.status].push(entry)
    }
    return GROUP_ORDER.map((key) => ({ key, title: GROUP_TITLE[key], items: map[key] }))
  }, [visibleEntries])

  useLayoutEffect(() => {
    if (!reschedulingId || !reschedulePopup) return
    const trigger = document.getElementById(rescheduleTriggerId.current)
    reschedulePopup.toggleAttribute('data-anchored', Boolean(trigger))
    if (!trigger) return

    const viewport = window.visualViewport
    const updatePosition = () => {
      const anchor = trigger.getBoundingClientRect()
      const { width, height } = reschedulePopup.getBoundingClientRect()
      const viewportLeft = viewport?.offsetLeft ?? 0
      const viewportTop = viewport?.offsetTop ?? 0
      const minLeft = viewportLeft + RESCHEDULE_VIEWPORT_INSET
      const minTop = viewportTop + RESCHEDULE_VIEWPORT_INSET
      const maxLeft =
        viewportLeft + (viewport?.width ?? window.innerWidth) - width - RESCHEDULE_VIEWPORT_INSET
      const maxTop =
        viewportTop + (viewport?.height ?? window.innerHeight) - height - RESCHEDULE_VIEWPORT_INSET
      // Tablet: the clock's lower/right edges meet the popup's upper/right edges.
      // Keep the existing desktop and Android Pilot placement.
      const placeBelow = !androidPilot && !isDesktop()
      const right = anchor.right + RESCHEDULE_GAP
      const left = anchor.left - width - RESCHEDULE_GAP
      const preferredLeft = placeBelow
        ? anchor.right - width
        : right <= maxLeft || left < minLeft
          ? right
          : left
      const above = anchor.top - height
      const preferredTop = placeBelow
        ? anchor.bottom > maxTop && above >= minTop
          ? above
          : anchor.bottom
        : anchor.top + (anchor.height - height) / 2

      reschedulePopup.style.setProperty(
        '--later-reschedule-left',
        `${Math.max(minLeft, Math.min(preferredLeft, maxLeft))}px`,
      )
      reschedulePopup.style.setProperty(
        '--later-reschedule-top',
        `${Math.max(minTop, Math.min(preferredTop, maxTop))}px`,
      )
    }

    updatePosition()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updatePosition)
    observer?.observe(trigger)
    observer?.observe(reschedulePopup)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    viewport?.addEventListener('resize', updatePosition)
    viewport?.addEventListener('scroll', updatePosition)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      viewport?.removeEventListener('resize', updatePosition)
      viewport?.removeEventListener('scroll', updatePosition)
    }
  }, [androidPilot, groups, reschedulePopup, reschedulingId, visibleError, visibleStatus])

  async function onComplete(entryId: string) {
    if (!accessToken) return
    setCompletingId(entryId)
    setActionError(null)
    try {
      await completeLater(accessToken, entryId)
      removeEntry(entryId)
      if (reschedulingId === entryId) setReschedulingId(null)
    } catch (error) {
      if (isNotFound(error)) {
        removeEntry(entryId)
        setActionError(MESSAGE_UNAVAILABLE)
      } else {
        setActionError('Не удалось отметить готовым. Повторите попытку.')
      }
    } finally {
      setCompletingId(null)
    }
  }

  function openInline(entry: LaterEntry) {
    if (!user) return false
    setActionError(null)
    navigate('/later', {
      state: {
        laterChat: { chatId: entry.message.chat_id, messageId: entry.message.id, ownerId: user.id },
      },
    })
    return true
  }

  function showUnavailableMessage() {
    setActionError(MESSAGE_UNAVAILABLE)
    navigate('/later', { replace: true })
    requestAnimationFrame(() => headingRef.current?.focus())
  }

  function startReschedule(entry: LaterEntry, triggerId: string) {
    rescheduleTriggerId.current = triggerId
    setActionError(null)
    setRescheduleError(null)
    setPicker(valuesFromDueAt(entry.due_at))
    setReschedulingId(entry.id)
  }

  async function submitReschedule(dueAt: string | null) {
    if (!accessToken || !reschedulingId || rescheduleBusy) return
    setRescheduleBusy(true)
    setRescheduleError(null)
    try {
      const result = await rescheduleLater(accessToken, reschedulingId, toDueAtPayload(dueAt))
      replaceEntry(result.entry, result.server_time)
      setExpandedGroups((current) => ({ ...current, [result.entry.status]: true }))
      setReschedulingId(null)
    } catch (error) {
      if (isNotFound(error)) {
        removeEntry(reschedulingId)
        setReschedulingId(null)
        setActionError(MESSAGE_UNAVAILABLE)
      } else {
        setRescheduleError('Не удалось перенести срок. Повторите попытку.')
      }
    } finally {
      setRescheduleBusy(false)
    }
  }

  function submitPicker() {
    const local = parseLaterDateTime(picker.date, picker.time)
    if (local === null) {
      setRescheduleError('Проверьте дату и время.')
      return
    }
    if (!isTodayOrLaterLocalDate(picker.date)) {
      setRescheduleError('Выберите сегодняшнюю или будущую дату.')
      return
    }
    void submitReschedule(local.toISOString())
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      <AppNav
        active="later"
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
          data-slot="android-later-header"
          // Match the title row used by the other web tabs; the caption and rule retain
          // their own space. Android Pilot has its own offsets in android-pilot.css.
          className={cn(
            'h-[133px] shrink-0 border-b-2 border-[#F0F3F7] px-4 pt-4 md:px-6 md:pt-10 lg:h-[108px] lg:border-b lg:border-border lg:px-4 lg:pt-[17px] dark:border-border',
            // In short landscape leave enough vertical room to scroll categories under the header.
            !androidPilot &&
              'max-lg:[@media(max-height:360px)]:h-auto max-lg:[@media(max-height:360px)]:pt-3 max-lg:[@media(max-height:360px)]:pb-3',
          )}
        >
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="font-auth text-lg/6 font-semibold tracking-normal"
          >
            Требует внимания
          </h1>
          <p className="mt-[15px] font-auth text-[13px]/5 text-[#94A3B8] lg:mt-[14px] lg:text-slate-500">
            Видно только вам
          </p>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
          {visibleStatus !== 'ready' ? (
            <ListSkeleton
              label="Загрузка напоминаний"
              compactLayout="later"
              decorative={visibleStatus === 'error'}
              className={
                !androidPilot && visibleStatus === 'error' ? 'md:max-lg:hidden' : undefined
              }
            />
          ) : null}

          {visibleStatus === 'ready' && visibleError && visibleError !== MESSAGE_UNAVAILABLE ? (
            <p className="px-4 pt-3 text-sm text-destructive" role="alert">
              {visibleError}
            </p>
          ) : null}

          {visibleStatus === 'ready' && !showGroups ? (
            <p
              data-android-later-inset
              className="px-4 py-3 text-sm text-muted-foreground md:px-6 lg:px-4"
            >
              Пока ничего не отложено
            </p>
          ) : null}

          {visibleStatus === 'ready' && showGroups ? (
            <div className="flex flex-col pb-6">
              {groups.map((group) => {
                const open =
                  group.items.length > 0 && (expandedGroups[group.key] ?? initiallyExpanded)
                const Chevron = open ? ChevronUp : ChevronDown
                const headingId = `later-group-${group.key}`
                const labelId = `${headingId}-label`
                return (
                  <section key={group.key} aria-labelledby={headingId}>
                    <h2
                      id={headingId}
                      aria-labelledby={labelId}
                      data-android-later-inset
                      className={cn(
                        'relative flex min-h-[46px] items-center px-4 text-sm font-medium text-muted-foreground after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-border md:px-6 lg:px-4',
                        !androidPilot && 'max-lg:min-h-11',
                      )}
                    >
                      <span
                        id={labelId}
                        className={cn(
                          'min-w-0 flex-1',
                          group.key === 'due' && 'text-destructive',
                          !androidPilot && group.key === 'unscheduled' && 'max-lg:text-[#94A3B8]',
                        )}
                      >
                        {group.title}
                      </span>
                      <button
                        type="button"
                        className={cn(
                          'flex shrink-0 items-center justify-end focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
                          androidPilot
                            ? 'absolute inset-0 w-full gap-4 px-4'
                            : 'max-lg:h-11 max-lg:w-[52px] max-lg:justify-between lg:absolute lg:inset-0 lg:w-full lg:gap-4 lg:px-4',
                        )}
                        aria-labelledby={labelId}
                        aria-expanded={open}
                        aria-description={`Напоминаний: ${group.items.length}`}
                        disabled={group.items.length === 0}
                        onClick={() =>
                          setExpandedGroups((current) => ({ ...current, [group.key]: !open }))
                        }
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'flex h-[22px] min-w-[22px] items-center justify-center rounded-full px-1 text-xs tabular-nums',
                            !androidPilot && 'max-lg:w-[22px] max-lg:px-0',
                            !androidPilot && group.items.length > 99 && 'max-lg:text-[10px]',
                            GROUP_COLOR[group.key],
                            !androidPilot && COMPACT_GROUP_COLOR[group.key],
                          )}
                        >
                          {!androidPilot && group.items.length > 99 ? (
                            <>
                              <span className="lg:hidden">99+</span>
                              <span className="max-lg:hidden">{group.items.length}</span>
                            </>
                          ) : (
                            group.items.length
                          )}
                        </span>
                        <Chevron
                          className={cn('size-4 shrink-0', !androidPilot && 'max-lg:size-5')}
                          aria-hidden
                        />
                      </button>
                    </h2>
                    {open ? (
                      <ul className="flex flex-col">
                        {group.items.map((entry) => (
                          <LaterCard
                            key={entry.id}
                            entry={entry}
                            authorName={
                              entry.message.sender_id === user?.id
                                ? user?.username
                                : authorNames
                                    .get(entry.message.chat_id)
                                    ?.get(entry.message.sender_id)?.username
                            }
                            rescheduling={reschedulingId === entry.id}
                            rescheduleBusy={rescheduleBusy || completingId === entry.id}
                            completing={completingId === entry.id}
                            onReschedule={(triggerId) => startReschedule(entry, triggerId)}
                            onComplete={() => void onComplete(entry.id)}
                            onOpenInline={() => openInline(entry)}
                          />
                        ))}
                      </ul>
                    ) : null}
                  </section>
                )
              })}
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
            key={location.key}
            chatId={selectedChat.chatId}
            peerUsername={selectedPeerUsername}
            peerId={selectedPeer?.[0].toLowerCase()}
            peerAvatarVersion={selectedPeerAvatarVersion}
            focusMessageId={selectedChat.messageId}
            compactLaterPreview={{
              to: `/chats/${selectedChat.chatId}`,
              state: {
                focusMessageId: selectedChat.messageId,
                peerUsername: selectedPeerUsername ?? undefined,
              },
            }}
            onReadCommitted={chatList.invalidate}
            onMessageUnavailable={showUnavailableMessage}
            backTo="later"
          />
        ) : visibleStatus !== 'ready' ? (
          <WorkspacePlaceholder />
        ) : allDone ? (
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            Вы всё разобрали
            <PartyPopper aria-hidden className="size-4 text-primary" />
          </div>
        ) : (
          <p className="max-w-sm px-6 text-center text-sm text-muted-foreground">
            {!showGroups
              ? 'Пока ничего не отложено. Откройте меню сообщения и выберите «Вернуться позже»'
              : 'Выберите категорию, чтобы начать'}
          </p>
        )}
      </main>

      {visibleStatus === 'error' ? (
        <RetryPanel
          overlay
          className={cn(
            selectedChat && 'max-lg:hidden lg:left-12 lg:right-auto lg:w-[344px]',
            !androidPilot &&
              'max-lg:items-center-safe max-lg:overflow-y-auto max-lg:px-3 max-lg:py-2 max-md:bottom-[clamp(0px,calc(420px-100%),72px)]',
          )}
          panelClassName={
            !androidPilot
              ? 'max-lg:min-h-[188px] max-lg:max-w-[346px] max-lg:justify-between max-lg:p-6'
              : undefined
          }
          message={visibleError ?? 'Не удалось загрузить напоминания. Повторите попытку.'}
          onRetry={() => void refresh()}
        />
      ) : null}

      {actionError === MESSAGE_UNAVAILABLE ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 z-[59] bg-slate-900/10 lg:hidden"
          />
          <div className="pointer-events-none absolute inset-x-0 top-1/2 z-[60] flex -translate-y-1/2 justify-center px-4 lg:left-[392px]">
            <div className="pointer-events-auto flex w-full max-w-[328px] items-center justify-between gap-2 rounded-lg border border-border bg-card p-4 shadow-lg">
              <p role="alert" className="text-sm font-medium">
                {MESSAGE_UNAVAILABLE}
              </p>
              <button
                type="button"
                aria-label="Закрыть уведомление"
                className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-2"
                onClick={() => {
                  setActionError(null)
                  headingRef.current?.focus()
                }}
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
          </div>
        </>
      ) : null}

      <Dialog.Root
        open={reschedulingId !== null}
        onOpenChange={(open, details) => {
          if (open) return
          // Keep "Done" unreachable until this PATCH settles so a late reply cannot reinsert the entry.
          if (rescheduleBusy) {
            details.cancel()
            return
          }
          setReschedulingId(null)
          setRescheduleError(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-slate-900/10" />
          <Dialog.Popup
            ref={setReschedulePopup}
            initialFocus={dateRef}
            finalFocus={() => {
              // Moving to another group remounts the row. A deleted row has no trigger to restore.
              const trigger = document.getElementById(rescheduleTriggerId.current)
              return trigger instanceof HTMLButtonElement && !trigger.disabled
                ? trigger
                : headingRef.current
            }}
            aria-busy={rescheduleBusy}
            className={cn(
              'fixed top-1/2 left-1/2 z-50 max-h-[calc(var(--app-height,100dvh)-1rem)] w-[min(calc(100%-1rem),216px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-border bg-card p-3 shadow-lg md:data-[anchored]:top-(--later-reschedule-top) md:data-[anchored]:left-(--later-reschedule-left) md:data-[anchored]:translate-none',
              !androidPilot && 'max-lg:w-[min(282px,calc(100%-1rem))]',
            )}
          >
            <Dialog.Title
              className={cn(
                'border-b border-border pb-2 text-sm/5 font-medium',
                !androidPilot && 'max-lg:text-base/6',
              )}
            >
              <span className={!androidPilot ? 'max-lg:sr-only' : undefined}>
                Перенести напоминание
              </span>
              {!androidPilot ? (
                <span aria-hidden className="lg:hidden">
                  Напомнить
                </span>
              ) : null}
            </Dialog.Title>
            <div className="mt-3.5">
              <LaterDateTimeFields
                dateId={dateId}
                dateRef={dateRef}
                disabled={rescheduleBusy}
                compactOnDesktop
                onClearDate={() => void submitReschedule(null)}
                onCancel={() => {
                  setReschedulingId(null)
                  setRescheduleError(null)
                }}
                timeId={timeId}
                date={picker.date}
                time={picker.time}
                onDateChange={(date) => {
                  setRescheduleError(null)
                  setPicker((value) => ({ ...value, date }))
                }}
                onTimeChange={(time) => {
                  setRescheduleError(null)
                  setPicker((value) => ({ ...value, time }))
                }}
              />
            </div>
            <div className="mt-[13px] flex justify-center">
              <Button
                type="button"
                variant="outline"
                className={cn('h-9 w-20 lg:h-8', !androidPilot && 'max-lg:h-11 max-lg:w-[100px]')}
                disabled={rescheduleBusy}
                onClick={submitPicker}
              >
                Выбрать
              </Button>
            </div>
            {rescheduleError ? (
              <p className="mt-4 text-xs text-destructive" role="alert">
                {rescheduleError}
              </p>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
