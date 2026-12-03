import type { Ref } from 'react'
import { Clock } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { formatDateInputValue, localDateInputValue } from '@/features/later/dateInput'

function openNativePicker(input: HTMLInputElement) {
  if (typeof input.showPicker !== 'function') return
  try {
    input.showPicker()
  } catch {
    // Some browsers open the native picker as part of their default click handling.
  }
}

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
  return (
    <div className="grid min-w-0 grid-cols-2 gap-[18px]">
      <div className="min-w-0 space-y-[17px]">
        <label htmlFor={dateId} className="text-[22px] leading-none text-muted-foreground">
          Дата
        </label>
        <div className="relative h-[46px] rounded-lg border border-border bg-background focus-within:border-[#94A3B8]">
          <Input
            ref={dateRef}
            id={dateId}
            type="date"
            min={localDateInputValue()}
            value={date}
            aria-label="Дата"
            className="absolute inset-0 z-10 h-full w-full cursor-pointer rounded-lg border-0 bg-transparent p-0 opacity-0 shadow-none focus-visible:ring-0"
            onClick={(event) => openNativePicker(event.currentTarget)}
            onChange={(event) => onDateChange(event.target.value)}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-[20px] leading-none text-foreground"
          >
            {formatDateInputValue(date)}
          </span>
        </div>
      </div>
      <div className="min-w-0 space-y-[17px]">
        <label htmlFor={timeId} className="text-[22px] leading-none text-muted-foreground">
          Время
        </label>
        <div className="relative h-[46px] min-w-0 rounded-lg border border-border bg-background focus-within:border-[#94A3B8]">
          <Clock
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-[14px] size-7 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id={timeId}
            type="time"
            value={time}
            className="absolute inset-0 z-10 h-full w-full rounded-lg border-0 bg-transparent p-0 pl-[56px] opacity-0 shadow-none focus-visible:ring-0"
            onClick={(event) => openNativePicker(event.currentTarget)}
            onChange={(event) => onTimeChange(event.target.value)}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-[56px] flex items-center text-[20px] leading-none text-foreground"
          >
            {time}
          </span>
        </div>
      </div>
    </div>
  )
}
