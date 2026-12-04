import { useId, useRef, useState, type Ref } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { formatDateInputValue, localDateInputValue } from '@/features/later/dateInput'

const monthLabel = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' })
const dayLabel = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'full' })
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']

export function LaterDateTimeFields({
  dateId,
  timeId,
  date,
  time,
  dateRef,
  onDateChange,
  onTimeChange,
}: {
  dateId: string
  timeId: string
  date: string
  time: string
  dateRef?: Ref<HTMLInputElement>
  onDateChange: (value: string) => void
  onTimeChange: (value: string) => void
}) {
  const calendarId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [month, setMonth] = useState<Date | null>(null)
  const today = localDateInputValue()
  const [hours = '', minutes = ''] = time.split(':')
  const offset = month ? (month.getDay() + 6) % 7 : 0
  const days = month ? new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate() : 0

  function toggleCalendar() {
    if (month) {
      setMonth(null)
      return
    }
    const selected = new Date(`${date}T12:00:00`)
    const start = date >= today && !Number.isNaN(selected.getTime()) ? selected : new Date()
    setMonth(new Date(start.getFullYear(), start.getMonth(), 1))
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2.5">
        <div className="min-w-0">
          <label htmlFor={dateId} className="text-sm">
            Дата
          </label>
          <div className="mt-1 flex items-center rounded-lg border border-border">
            <Input
              ref={dateRef}
              id={dateId}
              value={date}
              maxLength={10}
              placeholder="ГГГГ-ММ-ДД"
              aria-describedby={`${dateId}-format`}
              className="h-9 min-w-0 border-0 px-1.5 text-xs shadow-none"
              onChange={(event) => onDateChange(event.target.value)}
            />
            <span id={`${dateId}-format`} className="sr-only">
              Год, месяц, день через дефис
            </span>
            <button
              ref={toggleRef}
              type="button"
              aria-label="Календарь"
              aria-expanded={month !== null}
              aria-controls={month ? calendarId : undefined}
              className="mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded hover:bg-muted"
              onClick={toggleCalendar}
            >
              <CalendarDays className="size-4" aria-hidden />
            </button>
          </div>
          <span className="mt-1 block text-xs text-muted-foreground">
            {formatDateInputValue(date)}
          </span>
        </div>
        <fieldset className="min-w-0">
          <legend className="text-sm">Время</legend>
          <div className="mt-1 flex items-center gap-1">
            <Input
              id={`${timeId}-hours`}
              aria-label="Часы"
              inputMode="numeric"
              maxLength={2}
              value={hours}
              className="h-9 min-w-0 px-1 text-center"
              onChange={(event) =>
                onTimeChange(`${event.target.value.replace(/\D/g, '')}:${minutes}`)
              }
            />
            <span aria-hidden>:</span>
            <Input
              id={`${timeId}-minutes`}
              aria-label="Минуты"
              inputMode="numeric"
              maxLength={2}
              value={minutes}
              className="h-9 min-w-0 px-1 text-center"
              onChange={(event) =>
                onTimeChange(`${hours}:${event.target.value.replace(/\D/g, '')}`)
              }
            />
          </div>
        </fieldset>
      </div>
      {month ? (
        <div
          id={calendarId}
          role="group"
          aria-label="Календарь"
          className="rounded-lg border border-border p-2"
        >
          <div className="mb-1 flex items-center justify-between gap-1">
            <button
              type="button"
              aria-label="Предыдущий месяц"
              disabled={localDateInputValue(month).slice(0, 7) <= today.slice(0, 7)}
              className="rounded p-1 hover:bg-muted disabled:opacity-40"
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
            >
              <ChevronLeft className="size-4" aria-hidden />
            </button>
            <span aria-live="polite" className="text-center text-xs capitalize">
              {monthLabel.format(month)}
            </span>
            <button
              type="button"
              aria-label="Следующий месяц"
              className="rounded p-1 hover:bg-muted"
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
            >
              <ChevronRight className="size-4" aria-hidden />
            </button>
          </div>
          <div className="grid grid-cols-7 text-center text-xs">
            {weekdays.map((day) => (
              <span key={day} aria-hidden className="py-1 text-muted-foreground">
                {day}
              </span>
            ))}
            {Array.from({ length: offset }, (_, index) => (
              <span key={`empty-${index}`} />
            ))}
            {Array.from({ length: days }, (_, index) => {
              const day = new Date(month.getFullYear(), month.getMonth(), index + 1)
              const value = localDateInputValue(day)
              return (
                <button
                  key={value}
                  type="button"
                  aria-label={dayLabel.format(day)}
                  aria-pressed={value === date}
                  aria-current={value === today ? 'date' : undefined}
                  disabled={value < today}
                  className="h-8 rounded hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:opacity-40"
                  onClick={() => {
                    onDateChange(value)
                    setMonth(null)
                    toggleRef.current?.focus()
                  }}
                >
                  {index + 1}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
