/** Counts Unicode code points. Astral characters such as emoji occupy two UTF-16 units. */
export function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Keeps the first `max` Unicode code points. Does not split a surrogate pair. */
export function clipToCodePoints(value: string, max: number): string {
  if (value.length <= max) return value
  let end = 0
  let count = 0
  for (const point of value) {
    if (count >= max) return value.slice(0, end)
    end += point.length
    count++
  }
  return value
}

/** Chromium single-line inputs drop trailing line breaks and turn each internal break into a space. */
export function singleLineInsertion(text: string): string {
  let end = text.length
  while (end > 0 && (text[end - 1] === '\r' || text[end - 1] === '\n')) end--
  return text.slice(0, end).replace(/\r\n|[\r\n]/g, ' ')
}

/** Clip an initial paste. Return null to reject an edit that would discard an existing suffix. */
export function limitTextEdit(previous: string, next: string, max: number): string | null {
  const clipped = clipToCodePoints(next, max)
  return previous !== '' && clipped !== next ? null : clipped
}
