import { useCallback } from 'react'
import { codePointLength } from './codePoints'

/**
 * Cancel oversized insertions before the browser moves the caret or replaces the
 * selection. React's synthetic beforeInput doesn't cover all paste events.
 * The change handler still handles initial clipping and non-cancelable edits.
 */
export function useCodePointLimit(max: number) {
  return useCallback(
    (input: HTMLInputElement | null) => {
      if (!input) return
      const beforeInput = (event: InputEvent) => {
        if (!event.cancelable || event.isComposing) return
        const data = event.data ?? event.dataTransfer?.getData('text/plain')
        if (!data) return
        const { value, selectionStart, selectionEnd } = input
        if (!value || selectionStart === null || selectionEnd === null) return

        // DOM offsets use UTF-16. Slice first, then count the resulting code points.
        const next = value.slice(0, selectionStart) + data + value.slice(selectionEnd)
        if (next.length > max && codePointLength(next) > max) event.preventDefault()
      }
      input.addEventListener('beforeinput', beforeInput)
      return () => input.removeEventListener('beforeinput', beforeInput)
    },
    [max],
  )
}
