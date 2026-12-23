import { useCallback, useRef, useState, type ChangeEvent, type CompositionEvent } from 'react'
import { limitTextEdit, singleLineInsertion } from './codePoints'

function selection(input: HTMLInputElement, composing: boolean) {
  return {
    start: input.selectionStart ?? 0,
    end: input.selectionEnd ?? 0,
    direction: input.selectionDirection ?? undefined,
    composing,
  }
}

// Let the browser clip this edit itself so it records one native undo step.
// The limit is in UTF-16 units of the accepted prefix, never a fixed code-point count.
function clipNextInsertion(input: HTMLInputElement, units: number) {
  input.maxLength = units
  const reset = () => {
    window.clearTimeout(timer)
    input.removeEventListener('input', reset)
    input.removeAttribute('maxlength')
  }
  // A later listener may cancel beforeinput, in which case no input event fires.
  const timer = window.setTimeout(reset, 0)
  input.addEventListener('input', reset)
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

        if (!event.cancelable || event.defaultPrevented) return
        if (event.inputType !== 'insertText' && event.inputType !== 'insertFromPaste') return
        const text = event.data ?? event.dataTransfer?.getData('text/plain')
        if (!text) return

        // Rewriting input.value after a paste clears the browser's undo stack.
        const next =
          input.value.slice(0, range.start) +
          singleLineInsertion(text) +
          input.value.slice(range.end)
        if (next.length <= max) return
        const accepted = limitTextEdit(input.value, next, max)
        if (accepted === null) event.preventDefault()
        else if (accepted !== next) clipNextInsertion(input, accepted.length)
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
