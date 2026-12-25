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

function undoComposition(
  input: HTMLInputElement,
  value: string,
  range: ReturnType<typeof selection>,
) {
  const doc = input.ownerDocument
  // Unlike assigning .value or setRangeText(), native editing commands keep Undo.
  if (doc.activeElement !== input || !doc.execCommand?.('undo')) return

  if (input.value !== value) {
    // Some editors group the composition with the preceding keystrokes.
    input.select()
    doc.execCommand('insertText', false, value)
    return
  }

  // Keep the cancelled edit out of Redo. Replace the selection (or one adjacent
  // character) with itself so the browser retains the preceding Undo entries.
  input.setSelectionRange(range.start, range.end)
  if (range.start === range.end) {
    doc.getSelection()?.modify('extend', range.start ? 'backward' : 'forward', 'character')
  }
  const { start, end } = selection(input, false)
  doc.execCommand('insertText', false, value.slice(start, end))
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
    const next = cancelled ? null : limitTextEdit(value, input.value, max)
    // The native commands can dispatch input again. Keep those edits provisional.
    if (original?.composing && next === null && input.value !== value) {
      undoComposition(input, value, original)
    }
    before.current = null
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
      const input = event.currentTarget
      const range = selection(input, true)
      before.current = range
      // Changing selection direction ends Chromium's typing group without moving
      // the caret. Otherwise undoing the IME also removes the preceding typing.
      if (range.start === range.end && input.value) {
        const direction = range.direction === 'backward' ? 'forward' : 'backward'
        input.setSelectionRange(range.start, range.end, direction)
        input.setSelectionRange(range.start, range.end, range.direction)
      }
    },
    onChange(event: ChangeEvent<HTMLInputElement>) {
      if (before.current?.composing) setPreedit(event.currentTarget.value)
      else commit(event.currentTarget)
    },
    onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
      commit(event.currentTarget, event.data === '')
      setPreedit(null)
    },
  }
}
