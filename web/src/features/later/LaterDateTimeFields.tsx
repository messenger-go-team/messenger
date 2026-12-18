import { isAndroidTwa } from '@/android/twa'
import { useTwaBack } from '@/android/useTwaBack'
import { useLayoutEffect, useState, type Ref } from 'react'
import { Popover } from '@base-ui/react/popover'
import { ChevronLeft, ChevronRight, Clock } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  formatDateInputValue,
  isTodayOrLaterLocalDate,
  localDateInputValue,
  parseLaterDateTime,
} from '@/features/later/dateInput'
import { cn } from '@/lib/utils'

const monthLabel = new Intl.DateTimeFormat('ru-RU', { month: 'long' })
const dayLabel = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'full' })
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
const inputClass =
  'h-full min-w-0 rounded-md border-0 bg-transparent px-1 py-0 tabular-nums shadow-none focus-visible:ring-0 dark:bg-transparent'
const timeInputClass = cn(
  inputClass,
  'w-0 flex-1 rounded-[4px] px-0 text-center focus-visible:bg-border dark:focus-visible:bg-muted',
  'forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-[Highlight]',
)

export function LaterDateTimeFields({
  dateId,
  timeId,
  date,
  time,
  dateRef,
  disabled,
  compactOnDesktop,
  desktopChatReminder,
  onClearDate,
  onCancel,
  onDateChange,
  onTimeChange,
}: {
  dateId: string
  timeId: string
  date: string
  time: string
  dateRef?: Ref<HTMLInputElement>
  disabled?: boolean
  compactOnDesktop?: boolean
  desktopChatReminder?: boolean
  onClearDate?: () => void
  onCancel?: () => void
  onDateChange: (value: string) => void
  onTimeChange: (value: string) => void
}) {
  const [dateDraft, setDateDraft] = useState<string | null>(null)
  const [dateSelected, setDateSelected] = useState(false)
  const [month, setMonth] = useState<Date | null>(null)
  const [calendarPositioner, setCalendarPositioner] = useState<HTMLDivElement | null>(null)
  const calendarOpen = month !== null
  const compactWeb = !isAndroidTwa()
  useTwaBack(calendarOpen, 80, () => setMonth(null))

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!compactWeb || !calendarPositioner || !viewport) return

    // The portal is outside #root. Follow the same visual viewport offset as
    // the app shell when a mobile browser pans it above the on-screen keyboard.
    const syncViewportTop = () => {
      calendarPositioner.style.setProperty(
        '--later-calendar-viewport-top',
        String(Math.round(viewport.offsetTop)) + 'px',
      )
    }
    syncViewportTop()
    viewport.addEventListener('resize', syncViewportTop)
    viewport.addEventListener('scroll', syncViewportTop)
    return () => {
      viewport.removeEventListener('resize', syncViewportTop)
      viewport.removeEventListener('scroll', syncViewportTop)
    }
  }, [calendarPositioner, compactWeb])
  const fieldClass = cn(
    'mt-1 flex h-9 items-center rounded-[8px] border border-border',
    compactWeb && 'max-lg:h-10',
    (compactOnDesktop || desktopChatReminder) && 'lg:h-8',
  )
  const today = localDateInputValue()
  const dateParts =
    compactWeb &&
    !calendarOpen &&
    date !== today &&
    dateDraft === null &&
    parseLaterDateTime(date, '12:00')
      ? /^\d{4}-(\d{2})-(\d{2})$/.exec(date)
      : null
  const compactDate = dateParts ? `${dateParts[2]} . ${dateParts[1]}` : null
  const valueSize = compactWeb && 'max-lg:text-base/6'
  // Match Input's md breakpoint explicitly so it cannot shrink the tablet field.
  const inputValueSize = compactWeb ? 'text-base/6 md:text-base/6 lg:text-xs' : 'text-xs md:text-xs'
  const [hours = '', minutes = ''] = time.split(':')
  const offset = month ? (month.getDay() + 6) % 7 : 0
  const days = month ? new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate() : 0
  const cells = Math.ceil((offset + days) / 7) * 7

  function openCalendar(open: boolean) {
    if (!open) {
      setMonth(null)
      return
    }
    const selected = new Date(`${date}T12:00:00`)
    const start = date >= today && !Number.isNaN(selected.getTime()) ? selected : new Date()
    setMonth(new Date(start.getFullYear(), start.getMonth(), 1))
  }

  return (
    <Popover.Root open={month !== null} onOpenChange={openCalendar}>
      <div
        className={cn(
          'grid grid-cols-2 gap-4',
          compactWeb && 'max-lg:gap-5',
          desktopChatReminder && 'lg:gap-3',
        )}
      >
        <div className="min-w-0">
          <label htmlFor={dateId} className={cn('block text-sm/5', valueSize)}>
            Дата
          </label>
          <div
            className={cn(
              fieldClass,
              'group/date-field relative',
              'has-focus-visible:border-[#94A3B8] has-focus-visible:shadow-[0_2px_6px_rgba(15,23,42,0.16)]',
              'forced-colors:has-focus-visible:outline-2 forced-colors:has-focus-visible:outline-offset-1 forced-colors:has-focus-visible:outline-[Highlight]',
              (month || dateSelected) && 'border-[#94A3B8] bg-[#E2E8F0] dark:bg-slate-700',
            )}
          >
            <Popover.Trigger
              nativeButton={false}
              disabled={disabled}
              render={
                <Input
                  ref={dateRef}
                  id={dateId}
                  role="textbox"
                  value={dateDraft ?? formatDateInputValue(date)}
                  maxLength={10}
                  placeholder="ДД.ММ.ГГГГ"
                  aria-describedby={`${dateId}-format`}
                  className={cn(
                    inputClass,
                    'text-center',
                    inputValueSize,
                    compactDate &&
                      'max-lg:transition-none max-lg:group-not-focus-within/date-field:text-transparent',
                  )}
                  disabled={disabled}
                  onBlur={() => {
                    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) setDateDraft(null)
                  }}
                  onChange={(event) => {
                    const value = event.target.value
                    const parts = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value)
                    const nextDate = parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : value
                    setMonth(null)
                    setDateDraft(value)
                    setDateSelected(
                      isTodayOrLaterLocalDate(nextDate) &&
                        parseLaterDateTime(nextDate, '12:00') !== null,
                    )
                    onDateChange(nextDate)
                  }}
                />
              }
            />
            {compactDate ? (
              <span
                aria-hidden
                className="pointer-events-none absolute inset-0 grid place-items-center text-base/6 group-focus-within/date-field:invisible lg:hidden"
              >
                {compactDate}
              </span>
            ) : null}
            <span id={`${dateId}-format`} className="sr-only">
              Нажмите, чтобы открыть календарь, или введите дату в формате ДД.ММ.ГГГГ
            </span>
          </div>
        </div>
        <div role="group" aria-labelledby={`${timeId}-label`} className="min-w-0">
          <span id={`${timeId}-label`} className={cn('block text-sm/5', valueSize)}>
            Время
          </span>
          <div className={cn(fieldClass, 'gap-0.5 px-[min(8px,8%)] py-[3px]')}>
            <Clock
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 text-muted-foreground',
                compactWeb && 'max-lg:size-4.5',
              )}
            />
            <Input
              id={`${timeId}-hours`}
              aria-label="Часы"
              disabled={disabled}
              inputMode="numeric"
              maxLength={2}
              value={hours}
              className={cn(timeInputClass, inputValueSize)}
              onChange={(event) =>
                onTimeChange(`${event.target.value.replace(/\D/g, '')}:${minutes}`)
              }
            />
            <span aria-hidden className={cn('text-xs', valueSize)}>
              :
            </span>
            <Input
              id={`${timeId}-minutes`}
              aria-label="Минуты"
              disabled={disabled}
              inputMode="numeric"
              maxLength={2}
              value={minutes}
              className={cn(timeInputClass, inputValueSize)}
              onChange={(event) =>
                onTimeChange(`${hours}:${event.target.value.replace(/\D/g, '')}`)
              }
            />
          </div>
        </div>
      </div>
      {month ? (
        <Popover.Portal>
          <Popover.Positioner
            side="bottom"
            align="center"
            sideOffset={4}
            positionMethod="fixed"
            collisionPadding={8}
            sticky
            ref={setCalendarPositioner}
            className={cn(
              'z-[70]',
              compactWeb &&
                'max-md:top-[calc(var(--later-calendar-viewport-top,0px)+var(--app-height,100dvh)/2)]! max-md:left-1/2! max-md:-translate-1/2 max-md:transform-none!',
            )}
          >
            <Popover.Popup
              data-slot="later-calendar-popup"
              aria-label="Выбор даты"
              initialFocus={(interaction) => interaction === 'keyboard' || interaction === 'touch'}
              className={cn(
                'max-h-(--available-height) w-[min(274px,calc(100vw-16px))] overflow-auto rounded-lg border border-border bg-card p-2.5 shadow-lg',
                compactWeb
                  ? 'max-lg:w-[min(343px,calc(100vw-16px))] max-lg:overscroll-contain max-lg:rounded-none max-lg:border-none max-lg:bg-transparent max-lg:p-0 max-lg:shadow-none max-md:max-h-[max(0px,calc(var(--app-height,100dvh)-16px))]'
                  : 'max-md:w-[min(343px,calc(100vw-16px))]',
                compactWeb &&
                  onClearDate &&
                  'max-md:before:block max-md:before:h-[clamp(0px,calc(var(--app-height,100dvh)-496px),60px)]',
              )}
            >
              <div
                role="group"
                aria-label="Календарь"
                className={cn(
                  compactWeb &&
                    'max-lg:h-[420px] max-lg:rounded-lg max-lg:border max-lg:border-border max-lg:bg-card max-lg:px-4 max-lg:pt-[11px] max-lg:pb-[7px]',
                )}
              >
                <div
                  className={cn(
                    'mb-2 flex items-center justify-between gap-1',
                    compactWeb && 'max-lg:mb-3',
                  )}
                >
                  <button
                    type="button"
                    aria-label="Предыдущий месяц"
                    disabled={localDateInputValue(month).slice(0, 7) <= today.slice(0, 7)}
                    className={cn(
                      'rounded-lg border border-border p-1.5 hover:bg-muted disabled:opacity-40',
                      compactWeb && 'max-lg:grid max-lg:size-10 max-lg:place-items-center',
                    )}
                    onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
                  >
                    <ChevronLeft className="size-4" aria-hidden />
                  </button>
                  <span
                    aria-live="polite"
                    className={cn(
                      'text-center text-sm font-medium capitalize',
                      compactWeb && 'max-lg:font-auth max-lg:text-lg/6 max-lg:font-semibold',
                    )}
                  >
                    {monthLabel.format(month)} {month.getFullYear()}
                  </span>
                  <button
                    type="button"
                    aria-label="Следующий месяц"
                    className={cn(
                      'rounded-lg border border-border p-1.5 hover:bg-muted',
                      compactWeb && 'max-lg:grid max-lg:size-10 max-lg:place-items-center',
                    )}
                    onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
                  >
                    <ChevronRight className="size-4" aria-hidden />
                  </button>
                </div>
                <div
                  className={cn(
                    'grid grid-cols-7 text-center text-sm',
                    compactWeb && 'max-lg:grid-rows-[36px] max-lg:auto-rows-[52px]',
                  )}
                >
                  {weekdays.map((day) => (
                    <span
                      key={day}
                      aria-hidden
                      className={cn(
                        'py-2 text-xs text-muted-foreground',
                        compactWeb &&
                          'max-lg:grid max-lg:place-items-center max-lg:py-0 max-lg:text-base/6',
                      )}
                    >
                      {day}
                    </span>
                  ))}
                  {Array.from({ length: cells }, (_, index) => {
                    const day = new Date(month.getFullYear(), month.getMonth(), index + 1 - offset)
                    const value = localDateInputValue(day)
                    const outsideMonth = day.getMonth() !== month.getMonth()
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-label={dayLabel.format(day)}
                        aria-pressed={value === date}
                        aria-current={value === today ? 'date' : undefined}
                        disabled={outsideMonth || value < today}
                        className={cn(
                          'h-10 rounded enabled:hover:bg-muted enabled:aria-pressed:bg-[#52D6E1] enabled:aria-pressed:text-[#0F172A]',
                          compactWeb &&
                            'max-lg:m-auto max-lg:h-11 max-lg:w-full max-lg:max-w-11 max-lg:text-lg/6',
                          outsideMonth ? 'text-muted-foreground/60' : 'text-foreground',
                        )}
                        onClick={() => {
                          setDateSelected(true)
                          onDateChange(value)
                          setDateDraft(null)
                          setMonth(null)
                        }}
                      >
                        {day.getDate()}
                      </button>
                    )
                  })}
                </div>
              </div>
              {onClearDate ? (
                <div
                  data-slot="later-calendar-actions"
                  className={cn(
                    'mt-2 flex justify-between gap-2 border-t border-border pt-2',
                    compactWeb &&
                      'max-lg:h-[52px] max-lg:items-center max-lg:rounded-lg max-lg:border max-lg:bg-card max-lg:px-4 max-lg:py-0',
                  )}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(compactWeb && 'max-lg:h-11')}
                    onClick={() => {
                      setMonth(null)
                      onClearDate()
                    }}
                  >
                    Без срока
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(compactWeb && 'max-lg:h-11')}
                    onClick={onCancel}
                  >
                    Отмена
                  </Button>
                </div>
              ) : null}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      ) : null}
    </Popover.Root>
  )
}
