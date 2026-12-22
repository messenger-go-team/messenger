import { useCallback, useRef, useState, type ChangeEvent, type CompositionEvent } from 'react'
import { codePointLength, limitTextEdit } from './codePoints'

function selection(input: HTMLInputElement, composing: boolean) {
  return {
    start: input.selectionStart ?? 0,
    end: input.selectionEnd ?? 0,
    direction: input.selectionDirection ?? undefined,
    composing,
  }
}

/** Keep provisional IME text in the field and publish only completed edits. */
export function useCodePointLimit(
  value: string,
  max: number,
  onValueChange: (next: string) => void,
) {
  const before = useRef<ReturnType<typeof selection> | null>(null)
  const [preedit, setPreedit] = useState<string | null>(null)

  // Native beforeinput covers paste even when React's synthetic event does not.
  const ref = useCallback(
    (input: HTMLInputElement | null) => {
      if (!input) return
      const beforeInput = (event: InputEvent) => {
        if (before.current?.composing || event.isComposing) return
        const range = selection(input, false)
        before.current = range

        // Prevent definite overflow before it changes the browser's undo history.
        // Line breaks can disappear or become spaces. Check the actual result in onChange.
        if (!input.value || !event.cancelable || !event.data) return
        if (event.inputType !== 'insertText' && event.inputType !== 'insertFromPaste') return
        const minimum =
          input.value.slice(0, range.start) +
          event.data.replace(/[\r\n]/g, '') +
          input.value.slice(range.end)
        if (minimum.length > max && codePointLength(minimum) > max) event.preventDefault()
      }
      input.addEventListener('beforeinput', beforeInput)
      return () => {
        input.removeEventListener('beforeinput', beforeInput)
        before.current = null
        setPreedit(null)
      }
    },
    [max],
  )

  function commit(input: HTMLInputElement, cancelled = false) {
    const original = before.current
    before.current = null
    const next = cancelled ? null : limitTextEdit(value, input.value, max)
    if (next !== null) {
      onValueChange(next)
      return
    }
    // Letting React reset the value after this handler would move the caret to the end.
    if (input.value !== value) input.value = value
    if (original) input.setSelectionRange(original.start, original.end, original.direction)
  }

  return {
    ref,
    value: preedit ?? value,
    onCompositionStart(event: CompositionEvent<HTMLInputElement>) {
      before.current = selection(event.currentTarget, true)
    },
    onChange(event: ChangeEvent<HTMLInputElement>) {
      if (before.current?.composing) setPreedit(event.currentTarget.value)
      else commit(event.currentTarget)
    },
    onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
      setPreedit(null)
      commit(event.currentTarget, event.data === '')
    },
  }
}
