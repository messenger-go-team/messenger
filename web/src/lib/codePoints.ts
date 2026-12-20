/** Counts Unicode code points. Astral characters such as emoji occupy two UTF-16 units. */
export function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Keeps the first `max` Unicode code points. Does not split a surrogate pair. */
export function clipToCodePoints(value: string, max: number): string {
  if (codePointLength(value) <= max) return value
  return Array.from(value).slice(0, max).join('')
}
