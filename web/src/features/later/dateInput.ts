/** Format the current local calendar day as YYYY-MM-DD. */
export function localDateInputValue(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return [
    String(now.getFullYear()).padStart(4, '0'),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join('-')
}

/** Compare calendar days, deliberately ignoring the selected time of day. */
export function isTodayOrLaterLocalDate(value: string, now = new Date()): boolean {
  return (
    value.length === 10 && value[4] === '-' && value[7] === '-' && value >= localDateInputValue(now)
  )
}

/** Show the local current day as a label and other values as DD.MM.YYYY. */
export function formatDateInputValue(value: string, now = new Date()): string {
  if (value === localDateInputValue(now)) return 'Сегодня'
  const [year, month, day] = value.split('-')
  return year && month && day ? [day, month, year].join('.') : 'Выберите дату'
}

export function parseLaterDateTime(date: string, time: string): Date | null {
  const parts = /^(\d{1,2}):(\d{1,2})$/.exec(time)
  if (!parts) return null
  const hours = Number(parts[1])
  const minutes = Number(parts[2])
  const local = new Date(`${date}T00:00:00`)
  local.setHours(hours, minutes)
  return localDateInputValue(local) === date &&
    local.getHours() === hours &&
    local.getMinutes() === minutes
    ? local
    : null
}
