/** Counts Unicode code points. Astral characters such as emoji occupy two UTF-16 units. */
export function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Keeps the first `max` Unicode code points. Does not split a surrogate pair. */
export function clipToCodePoints(value: string, max: number): string {
  if (codePointLength(value) <= max) return value
  return Array.from(value).slice(0, max).join('')
}

/** Clip an initial paste. Return null to reject an edit that would discard an existing suffix. */
export function limitTextEdit(previous: string, next: string, max: number): string | null {
  if (!previous) return clipToCodePoints(next, max)
  return codePointLength(next) > max ? null : next
}
