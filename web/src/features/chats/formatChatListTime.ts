function parseValidDate(iso: string): Date | null {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

const clockFormat = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})
const dayFormat = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

function formatClock(date: Date): string {
  return clockFormat.format(date)
}

export function formatChatMessageTime(iso: string): string {
  const date = parseValidDate(iso)
  return date ? formatClock(date) : ''
}

export function formatChatDay(iso: string, today: Date, yesterday: Date): string {
  const date = parseValidDate(iso)
  if (!date) return ''
  if (isSameCalendarDay(date, today)) return 'сегодня'
  if (isSameCalendarDay(date, yesterday)) return 'вчера'
  return dayFormat.format(date)
}

/** Время последнего сообщения для строки списка: сегодня HH:mm, иначе краткая дата. */
export function formatChatListTime(iso: string, now = new Date()): string {
  const date = parseValidDate(iso)
  if (!date) return ''

  if (isSameCalendarDay(date, now)) {
    return formatClock(date)
  }

  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
  }).format(date)
}

/** Подпись срока напоминания в локальном времени: «dd.mm.yy в HH:mm». */
export function formatReminderDueLabel(iso: string): string {
  const date = parseValidDate(iso)
  if (!date) return ''

  const day = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  }).format(date)
  return `${day} в ${formatClock(date)}`
}
