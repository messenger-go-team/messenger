import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { AlertDialog } from '@base-ui/react/alert-dialog'
import { Dialog } from '@base-ui/react/dialog'
import { Bell, ChevronDown, ChevronUp } from 'lucide-react'
import { ApiError } from '@/api/client'
import { completeLater, rescheduleLater, type LaterEntry, type LaterStatus } from '@/api/later'
import { AppNav } from '@/components/AppNav'
import { ListSkeleton } from '@/components/ListSkeleton'
import { RetryPanel } from '@/components/RetryPanel'
import { Button, buttonVariants } from '@/components/ui/button'
import { useAuth } from '@/features/auth/useAuth'
import { formatChatListTime } from '@/features/chats/formatChatListTime'
import { LaterDateTimeFields } from '@/features/later/LaterDateTimeFields'
import { isTodayOrLaterLocalDate } from '@/features/later/dateInput'
import { toDueAtPayload } from '@/features/later/dueAt'
import { compareLaterEntries } from '@/features/later/laterOrder'
import type { LaterRemindersStatus } from '@/features/later/LaterRemindersStore'
import { useLaterReminders } from '@/features/later/useLaterReminders'
import { cn } from '@/lib/utils'

const MESSAGE_UNAVAILABLE = 'Сообщение недоступно'
const RESCHEDULE_GAP = 16
const RESCHEDULE_VIEWPORT_INSET = 8

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404
}

const GROUP_ORDER: LaterStatus[] = ['due', 'scheduled', 'unscheduled']

const GROUP_TITLE: Record<LaterStatus, string> = {
  due: 'Сейчас',
  scheduled: 'Запланировано',
  unscheduled: 'Без срока',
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
  const { logout } = useAuth()
  const { refresh, removeEntry, replaceEntry } = useLaterReminders()
  const [actionError, setActionError] = useState<string | null>(null)
  const [completingId, setCompletingId] = useState<string | null>(null)
  const [reschedulingId, setReschedulingId] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<LaterStatus, boolean>>({
    due: false,
    scheduled: false,
    unscheduled: false,
  })
  const [picker, setPicker] = useState({ date: '', time: '' })
  const [rescheduleBusy, setRescheduleBusy] = useState(false)
  const [rescheduleError, setRescheduleError] = useState<string | null>(null)
  const [reschedulePopup, setReschedulePopup] = useState<HTMLDivElement | null>(null)
  const rescheduleTriggerId = useRef('')
  const headingRef = useRef<HTMLHeadingElement>(null)
  const dateId = useId()
  const timeId = useId()

  const visibleEntries = entries
  const visibleStatus = status
  const visibleError = actionError ?? loadError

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
    return GROUP_ORDER.map((key) => ({ key, title: GROUP_TITLE[key], items: map[key] })).filter(
      (group) => group.items.length > 0,
    )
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
      const right = anchor.right + RESCHEDULE_GAP
      const left = anchor.left - width - RESCHEDULE_GAP
      const preferredLeft = right <= maxLeft || left < minLeft ? right : left
      const preferredTop = anchor.top + (anchor.height - height) / 2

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
  }, [groups, reschedulePopup, reschedulingId, visibleError, visibleStatus])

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
    const local = new Date(`${picker.date}T${picker.time}:00`)
    if (Number.isNaN(local.getTime())) {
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
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground md:flex-row">
      <AppNav active="later" onLogout={() => void logout()} className="order-last md:order-first" />

      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-card lg:w-[480px] lg:flex-none lg:border-r lg:border-border">
        <header className="flex items-center gap-3 px-4 pt-5 pb-3">
          <h1 ref={headingRef} tabIndex={-1} className="text-xl font-semibold tracking-tight">
            Важно
          </h1>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">
          {visibleStatus === 'loading' ? <ListSkeleton label="Загрузка напоминаний" /> : null}

          {visibleStatus === 'error' ? (
            <RetryPanel
              message={visibleError ?? 'Не удалось загрузить напоминания. Повторите попытку.'}
              onRetry={() => void refresh()}
            />
          ) : null}

          {visibleStatus === 'ready' && visibleError ? (
            <p className="px-4 pt-3 text-sm text-destructive" role="alert">
              {visibleError}
            </p>
          ) : null}

          {visibleStatus === 'ready' && visibleEntries.length === 0 ? (
            <div className="flex flex-col items-center gap-4 px-6 py-16 text-center">
              <span
                aria-hidden
                className="inline-flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground"
              >
                <Bell className="size-7" />
              </span>
              <div className="space-y-1">
                <p className="text-base font-semibold">Пока пусто</p>
                <p className="text-sm text-muted-foreground">
                  Отметьте сообщение «Вернуться позже» в чате — оно появится здесь.
                </p>
              </div>
            </div>
          ) : null}

          {visibleStatus === 'ready' && groups.length > 0 ? (
            <div className="flex flex-col gap-4 pb-6">
              {groups.map((group) => {
                const open = !collapsedGroups[group.key]
                const Chevron = open ? ChevronUp : ChevronDown
                return (
                  <section key={group.key} aria-labelledby={`later-group-${group.key}`}>
                    <h2 id={`later-group-${group.key}`} className="text-xs font-semibold">
                      <button
                        type="button"
                        className="flex min-h-11 w-full items-center justify-between gap-3 px-4 text-left tracking-wide text-muted-foreground uppercase"
                        aria-expanded={open}
                        onClick={() =>
                          setCollapsedGroups((current) => ({
                            ...current,
                            [group.key]: !current[group.key],
                          }))
                        }
                      >
                        <span>{group.title}</span>
                        <Chevron className="size-4 shrink-0" aria-hidden />
                      </button>
                    </h2>
                    {open ? (
                      <ul className="flex flex-col">
                        {group.items.map((entry) => (
                          <li key={entry.id} className="border-b border-border px-4 py-3">
                            <div className="flex items-start gap-2">
                              <Link
                                to={`/chats/${entry.message.chat_id}`}
                                state={{ focusMessageId: entry.message.id }}
                                className="min-w-0 flex-1 space-y-1 hover:opacity-90"
                              >
                                {entry.due_at ? (
                                  <time
                                    className="text-xs text-muted-foreground"
                                    dateTime={entry.due_at}
                                  >
                                    {formatChatListTime(entry.due_at)}
                                  </time>
                                ) : null}
                                <p className="line-clamp-2 text-sm text-foreground">
                                  {entry.message.body}
                                </p>
                              </Link>
                              <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  id={`later-reschedule-${entry.id}`}
                                  aria-haspopup="dialog"
                                  disabled={rescheduleBusy || completingId === entry.id}
                                  onClick={(event) =>
                                    startReschedule(entry, event.currentTarget.id)
                                  }
                                >
                                  Перенести
                                </Button>
                                <AlertDialog.Root>
                                  <AlertDialog.Trigger
                                    className={cn(
                                      buttonVariants({ variant: 'outline', size: 'sm' }),
                                      'shrink-0',
                                    )}
                                    disabled={completingId === entry.id}
                                  >
                                    Готово
                                  </AlertDialog.Trigger>
                                  <AlertDialog.Portal>
                                    <AlertDialog.Backdrop className="fixed inset-0 z-50 bg-black/40" />
                                    <AlertDialog.Popup className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-lg outline-none">
                                      <AlertDialog.Title className="text-lg font-semibold">
                                        Убрать из «Важно»?
                                      </AlertDialog.Title>
                                      <AlertDialog.Description className="mt-2 text-sm text-muted-foreground">
                                        Запись исчезнет из списка. Сообщение в чате останется.
                                      </AlertDialog.Description>
                                      <div className="mt-4 flex justify-end gap-2">
                                        <AlertDialog.Close
                                          className={cn(buttonVariants({ variant: 'outline' }))}
                                        >
                                          Отмена
                                        </AlertDialog.Close>
                                        <AlertDialog.Close
                                          className={cn(buttonVariants())}
                                          onClick={() => void onComplete(entry.id)}
                                        >
                                          Готово
                                        </AlertDialog.Close>
                                      </div>
                                    </AlertDialog.Popup>
                                  </AlertDialog.Portal>
                                </AlertDialog.Root>
                              </div>
                            </div>
                          </li>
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

      <main className="hidden min-w-0 flex-1 items-center justify-center bg-muted/20 lg:flex">
        <p className="max-w-sm px-6 text-center text-sm text-muted-foreground">
          Выберите напоминание, чтобы открыть сообщение в чате
        </p>
      </main>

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
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-slate-900/25 backdrop-blur-[2px]" />
          <Dialog.Popup
            ref={setReschedulePopup}
            finalFocus={() => {
              // Moving to another group remounts the row. A deleted row has no trigger to restore.
              const trigger = document.getElementById(rescheduleTriggerId.current)
              return trigger instanceof HTMLButtonElement && !trigger.disabled
                ? trigger
                : headingRef.current
            }}
            aria-busy={rescheduleBusy}
            className="fixed top-1/2 left-1/2 z-50 max-h-[calc(var(--app-height,100dvh)-1rem)] w-[min(calc(100%-1rem),320px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-3 shadow-lg lg:data-[anchored]:top-(--later-reschedule-top) lg:data-[anchored]:left-(--later-reschedule-left) lg:data-[anchored]:translate-none"
          >
            <Dialog.Title className="border-b border-border pb-2 text-sm/5 font-medium">
              Перенести срок
            </Dialog.Title>
            <div className="mt-3.5">
              <LaterDateTimeFields
                dateId={dateId}
                timeId={timeId}
                date={picker.date}
                time={picker.time}
                onDateChange={(date) => {
                  setRescheduleError(null)
                  setPicker((value) => ({ ...value, date }))
                }}
                onTimeChange={(time) => setPicker((value) => ({ ...value, time }))}
              />
            </div>
            <div className="mt-[13px] flex justify-center">
              <Button
                type="button"
                variant="outline"
                className="h-9 w-24"
                disabled={rescheduleBusy}
                onClick={submitPicker}
              >
                Выбрать
              </Button>
            </div>
            <div className="mt-4 flex gap-2">
              <Button
                type="button"
                variant="ghost"
                className="flex-1"
                disabled={rescheduleBusy}
                onClick={() => void submitReschedule(null)}
              >
                Без срока
              </Button>
              <Dialog.Close
                disabled={rescheduleBusy}
                render={<Button type="button" variant="ghost" className="flex-1" />}
              >
                Отмена
              </Dialog.Close>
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
