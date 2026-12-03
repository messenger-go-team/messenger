/** Format the current local calendar day for a native date input. */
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
