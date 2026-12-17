import { useTwaBack } from '@/android/useTwaBack'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '@base-ui/react/dialog'
import { Bookmark, Calendar, Clock, MoreVertical, Moon } from 'lucide-react'
import { saveForLater } from '@/api/later'
import { Button } from '@/components/ui/button'
import { dueAtEvening, dueAtInOneHour, toDueAtPayload } from '@/features/later/dueAt'
import { LaterDateTimeFields } from '@/features/later/LaterDateTimeFields'
import {
  isTodayOrLaterLocalDate,
  localDateInputValue,
  parseLaterDateTime,
} from '@/features/later/dateInput'
import { useOptionalLaterReminders } from '@/features/later/useLaterReminders'
import { BREAKPOINTS } from '@/lib/breakpoints'
import { cn } from '@/lib/utils'

type Panel = 'closed' | 'menu' | 'picker'
const PANEL_GAP = 8
const PANEL_WIDTH = 216
const DESKTOP_PICKER_WIDTH = 214
const MOBILE_MENU_WIDTH = 244

/** Hover ряда: Figma 426:22967 — серо-голубой muted, не cyan accent. */
const menuItemClass =
  'mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground hover:bg-muted focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring max-md:mx-0 max-md:h-9 max-md:w-full lg:h-7 lg:rounded-[4px] lg:py-0 lg:hover:bg-border'

type MenuCloser = (returnFocus: boolean) => void

let activeLaterMenu: { id: symbol; close: MenuCloser } | null = null

function claimLaterMenu(id: symbol, close: MenuCloser) {
  if (activeLaterMenu && activeLaterMenu.id !== id) activeLaterMenu.close(false)
  activeLaterMenu = { id, close }
}

function releaseLaterMenu(id: symbol) {
  if (activeLaterMenu?.id === id) activeLaterMenu = null
}

function eveningHint(now = new Date()): string {
  return now.getHours() >= 19 ? 'завтра в 19:00' : 'сегодня в 19:00'
}

function defaultPickerValues(now = new Date()) {
  const hours = String(now.getHours()).padStart(2, '0')
  const minutes = String(now.getMinutes()).padStart(2, '0')
  return {
    date: localDateInputValue(now),
    time: `${hours}:${minutes}`,
  }
}

function placePanel(
  trigger: DOMRect,
  element: HTMLDivElement,
  preferredWidth: number,
  center = false,
  pane?: DOMRect,
) {
  const viewport = window.visualViewport
  const viewportWidth = viewport?.width ?? window.innerWidth
  const viewportHeight = viewport?.height ?? window.innerHeight
  const insetX = Math.min(PANEL_GAP, viewportWidth / 2)
  const insetY = Math.min(PANEL_GAP, viewportHeight / 2)
  const viewportLeft = (viewport?.offsetLeft ?? 0) + insetX
  const viewportRight = viewportLeft + viewportWidth - insetX * 2
  const paneLeft = pane ? Math.max(viewportLeft, pane.left + PANEL_GAP) : viewportLeft
  const paneRight = pane ? Math.min(viewportRight, pane.right - PANEL_GAP) : viewportRight
  const usePane = pane !== undefined && paneRight - paneLeft >= preferredWidth
  const left = usePane ? paneLeft : viewportLeft
  const maxWidth = (usePane ? paneRight : viewportRight) - left
  const top = (viewport?.offsetTop ?? 0) + insetY
  const maxHeight = viewportHeight - insetY * 2
  const width = Math.min(maxWidth, preferredWidth)
  const bottom = top + maxHeight

  element.style.width = `${width}px`
  element.style.maxHeight = `${maxHeight}px`
  // Include borders when measuring content in a panel that may already be scrollable.
  const height = Math.min(
    maxHeight,
    element.scrollHeight + element.offsetHeight - element.clientHeight,
  )
  if (center) {
    element.style.top = `${top + (maxHeight - height) / 2}px`
    element.style.left = `${left + (maxWidth - width) / 2}px`
    return
  }
  const below = trigger.bottom + PANEL_GAP
  const above = trigger.top - PANEL_GAP
  const placeBelow = bottom - below >= height || bottom - below >= above - top

  // If neither side fits, overlap the anchor and keep every control in the visible viewport.
  element.style.top = `${Math.min(Math.max(placeBelow ? below : above - height, top), bottom - height)}px`
  const anchorLeft = usePane
    ? trigger.right + PANEL_GAP
    : trigger.left + (trigger.width - width) / 2
  element.style.left = `${Math.min(Math.max(anchorLeft, left), left + maxWidth - width)}px`
  element.dataset.placement = placeBelow ? 'below' : 'above'
}

/** Меню «Вернуться позже» на сообщении: 4 пресета + выбор даты/времени. */
export function MessageLaterMenu({
  accessToken,
  chatId,
  messageId,
  disabled,
  align,
  compactPill = false,
}: {
  accessToken: string
  chatId: string
  messageId: string
  disabled?: boolean
  align?: 'start' | 'end'
  compactPill?: boolean
}) {
  const reminders = useOptionalLaterReminders()
  const [panel, setPanel] = useState<Panel>('closed')
  const [floating, setFloating] = useState<HTMLDivElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [noticeCoords, setNoticeCoords] = useState<{ top: number; left: number } | null>(null)
  const [picker, setPicker] = useState(defaultPickerValues)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dateRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const panelId = useRef<symbol | null>(null)
  const saving = useRef(false)
  const noticeTimer = useRef<number | null>(null)
  const instanceId = useRef(Symbol('later-menu'))
  const dateId = useId()
  const timeId = useId()

  const closePanel = useCallback((returnFocus: boolean) => {
    panelId.current = null
    setPanel('closed')
    releaseLaterMenu(instanceId.current)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  useTwaBack(panel !== 'closed', 60, () => {
    if (!busy) closePanel(true)
  })

  function openPanel(next: Panel) {
    claimLaterMenu(instanceId.current, closePanel)
    panelId.current = Symbol()
    setPanel(next)
  }

  useLayoutEffect(() => {
    if (panel === 'closed' || !floating) return
    const update = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const isDesktop =
        window.matchMedia?.(`(min-width: ${BREAKPOINTS.desktop}px)`).matches ??
        window.innerWidth >= BREAKPOINTS.desktop
      const pane =
        isDesktop && panel === 'menu' && align === 'start'
          ? trigger.closest('[data-slot="chat-thread"]')?.getBoundingClientRect()
          : undefined
      const isMobile = window.matchMedia?.(`(width < ${BREAKPOINTS.tablet}px)`).matches
      const menuWidth =
        (isMobile ?? window.innerWidth < BREAKPOINTS.tablet) ? MOBILE_MENU_WIDTH : PANEL_WIDTH
      const pickerWidth = isDesktop ? DESKTOP_PICKER_WIDTH : PANEL_WIDTH
      placePanel(
        rect,
        floating,
        panel === 'menu' ? menuWidth : pickerWidth,
        panel === 'picker' &&
          (isMobile ?? (viewport?.width ?? window.innerWidth) < BREAKPOINTS.tablet),
        pane,
      )
    }
    const viewport = window.visualViewport
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(floating)
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
    }
  }, [align, panel, floating])

  useLayoutEffect(() => {
    if (panel === 'menu') {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    }
  }, [panel])

  useEffect(() => {
    if (panel !== 'menu' || !floating) return

    function onOutsideClick(event: MouseEvent) {
      const target = event.target
      if (!(target instanceof Node)) return
      if (floating?.contains(target) || triggerRef.current?.contains(target)) return
      closePanel(false)
    }

    document.addEventListener('click', onOutsideClick, true)
    return () => document.removeEventListener('click', onOutsideClick, true)
  }, [panel, floating, closePanel])

  useEffect(() => {
    const id = instanceId.current
    return () => {
      panelId.current = null
      releaseLaterMenu(id)
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    }
  }, [])

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    )
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      closePanel(true)
      return
    }
    if (event.key === 'Tab') {
      // Let native Tab continue in the chat's focus order from the trigger.
      closePanel(true)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (items.length === 0) return
      const next =
        event.key === 'ArrowDown'
          ? items[(index + 1 + items.length) % items.length]
          : items[(index - 1 + items.length) % items.length]
      next?.focus()
    }
  }

  async function persist(dueAt: string | null, successText: string) {
    const submittedPanel = panelId.current
    if (!submittedPanel || saving.current) return
    saving.current = true
    setBusy(true)
    setError(null)
    try {
      const saved = await saveForLater(accessToken, {
        chat_id: chatId,
        message_id: messageId,
        due_at: toDueAtPayload(dueAt),
      })
      // Общий список и таймер ближайшего срока должны сразу увидеть новую запись.
      reminders?.replaceEntry(saved.entry, saved.server_time)
      if (!triggerRef.current) return
      // This response can arrive after dismissal or after another panel opens.
      if (panelId.current === submittedPanel) {
        closePanel(panel === 'menu' && (floating?.contains(document.activeElement) ?? false))
      }
      const rect = triggerRef.current?.getBoundingClientRect()
      const noticeWidth = 192
      if (rect) {
        // Держим тост справа от триггера / в viewport — не наезжает на список чатов.
        const left = Math.min(Math.max(rect.left, 12), window.innerWidth - noticeWidth - 12)
        setNoticeCoords({ top: rect.bottom + 8, left })
      } else {
        setNoticeCoords(null)
      }
      setNotice(successText)
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
      noticeTimer.current = window.setTimeout(() => {
        noticeTimer.current = null
        setNotice(null)
        setNoticeCoords(null)
      }, 2500)
    } catch {
      if (panelId.current === submittedPanel) {
        setError('Не удалось сохранить. Повторите попытку.')
      }
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  function submitPicker() {
    if (saving.current) return
    const local = parseLaterDateTime(picker.date, picker.time)
    if (local === null) {
      setError('Проверьте дату и время.')
      return
    }
    if (!isTodayOrLaterLocalDate(picker.date)) {
      setError('Выберите сегодняшнюю или будущую дату.')
      return
    }
    void persist(local.toISOString(), 'Напоминание сохранено')
  }

  const menu =
    panel === 'menu'
      ? createPortal(
          <div
            ref={setFloating}
            style={{ width: PANEL_WIDTH }}
            className="fixed z-50 overflow-y-auto overscroll-contain rounded-xl border border-border bg-card shadow-md lg:rounded-[8px] lg:border-0"
            aria-busy={busy}
          >
            <div
              ref={menuRef}
              role="menu"
              data-message-action-overlay
              aria-label="Вернуться позже"
              className="py-1 max-md:p-[3px]"
              onKeyDown={onMenuKeyDown}
            >
              <p className="mb-1 border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground max-md:flex max-md:h-9 max-md:items-center lg:mx-1 lg:flex lg:h-7 lg:items-center lg:px-2 lg:py-0 lg:text-sm/5 lg:text-foreground">
                Вернуться позже
              </p>
              <button
                type="button"
                role="menuitem"
                className={menuItemClass}
                aria-disabled={busy}
                onClick={() => void persist(null, 'Сохранено без срока')}
              >
                <Bookmark className="size-4 shrink-0" aria-hidden />
                Просто сохранить
              </button>
              <button
                type="button"
                role="menuitem"
                className={menuItemClass}
                aria-disabled={busy}
                onClick={() => void persist(dueAtInOneHour(), 'Напомним через час')}
              >
                <Clock className="size-4 shrink-0" aria-hidden />
                Через 1 час
              </button>
              <button
                type="button"
                role="menuitem"
                className={cn(menuItemClass, 'justify-between')}
                aria-disabled={busy}
                onClick={() => void persist(dueAtEvening(), 'Напомним вечером')}
              >
                <span className="inline-flex items-center gap-2">
                  <Moon className="size-4 shrink-0" aria-hidden />
                  Вечером
                </span>
                <span className="text-xs text-muted-foreground">{eveningHint()}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={menuItemClass}
                aria-disabled={busy}
                onClick={() => {
                  if (saving.current) return
                  setPicker(defaultPickerValues())
                  openPanel('picker')
                }}
              >
                <Calendar className="size-4 shrink-0" aria-hidden />
                Выбрать время
              </button>
              {error ? (
                <p className="px-3 py-2 text-xs text-destructive" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          </div>,
          document.body,
        )
      : null

  return (
    <div
      data-message-action-surface={compactPill || undefined}
      data-slot={compactPill ? 'compact-message-action-pill' : undefined}
      className={cn(
        compactPill
          ? 'sticky top-1 bottom-1 z-10 shrink-0 rounded-[14px] bg-card shadow-sm'
          : [
              'relative transition-opacity opacity-100',
              // Non-compact touch keeps the existing trigger; mouse shows on hover/focus.
              '[@media(hover:hover)_and_(pointer:fine)]:opacity-0',
              '[@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:opacity-100',
              'focus-within:opacity-100',
            ],
        panel !== 'closed' && 'opacity-100',
        disabled && 'pointer-events-none opacity-0',
      )}
    >
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          'inline-flex items-center justify-center text-muted-foreground hover:bg-accent',
          compactPill ? 'size-11 rounded-[14px]' : 'size-7 rounded-md',
        )}
        aria-label="Действия с сообщением"
        aria-haspopup="menu"
        aria-expanded={panel !== 'closed'}
        disabled={disabled}
        onKeyDown={(event) => {
          if (panel === 'closed' && event.key === 'ArrowDown') {
            event.preventDefault()
            setError(null)
            openPanel('menu')
          }
        }}
        onClick={() => {
          setError(null)
          if (panel === 'closed') openPanel('menu')
          else closePanel(true)
        }}
      >
        <MoreVertical aria-hidden="true" className={compactPill ? 'size-5' : 'size-4'} />
      </button>

      {menu}

      <Dialog.Root
        open={panel === 'picker'}
        onOpenChange={(open) => {
          if (!open) closePanel(false)
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-slate-900/10" />
          <Dialog.Popup
            data-message-action-overlay
            initialFocus={dateRef}
            finalFocus={triggerRef}
            ref={setFloating}
            aria-busy={busy}
            style={{ width: PANEL_WIDTH }}
            className="fixed z-50 overflow-y-auto overscroll-contain rounded-lg border border-border bg-card px-3 pt-2.5 pb-3.5 shadow-md lg:rounded-[8px] lg:px-2 lg:pt-3 lg:pb-2"
          >
            <Dialog.Title className="border-b border-border pb-2 text-sm/5 font-medium lg:-mx-1 lg:px-1">
              Напомнить
            </Dialog.Title>
            <div className="mt-3.5 lg:mt-[11px]">
              <LaterDateTimeFields
                dateId={dateId}
                timeId={timeId}
                date={picker.date}
                time={picker.time}
                dateRef={dateRef}
                desktopChatReminder
                onDateChange={(date) => {
                  setError(null)
                  setPicker((value) => ({ ...value, date }))
                }}
                onTimeChange={(time) => {
                  setError(null)
                  setPicker((value) => ({ ...value, time }))
                }}
              />
            </div>
            <div className="mt-[13px] flex justify-center lg:mt-4">
              <Button
                type="button"
                variant="outline"
                className="h-9 w-20 lg:h-8"
                aria-disabled={busy}
                onClick={submitPicker}
              >
                Выбрать
              </Button>
            </div>
            {error ? (
              <p className="mt-4 text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {notice
        ? createPortal(
            <p
              className="pointer-events-none fixed z-[60] w-48 rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground shadow-md"
              style={
                noticeCoords
                  ? { top: noticeCoords.top, left: noticeCoords.left }
                  : { top: 16, right: 16 }
              }
              role="status"
            >
              {notice}
            </p>,
            document.body,
          )
        : null}
    </div>
  )
}
