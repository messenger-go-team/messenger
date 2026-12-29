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

function restoreSelection(input: HTMLInputElement, range: ReturnType<typeof selection>) {
  input.setSelectionRange(range.start, range.end, range.direction)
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
  const origin = useRef<{ value: string; start: number; end: number } | null>(null)
  const [preedit, setPreedit] = useState<string | null>(null)

  // Native beforeinput covers paste even when React's synthetic event does not.
  const ref = useCallback(
    (input: HTMLInputElement | null) => {
      if (!input) return
      // Drop focuses the field and moves the caret before beforeinput.
      let selectionBeforeDrop: ReturnType<typeof selection> | null = null
      let movedSelection: { start: number; end: number } | null = null
      const rememberDropSelection = () => {
        selectionBeforeDrop = selection(input, false)
      }
      const rememberSelfDrag = () => {
        const range = selection(input, false)
        movedSelection = { start: range.start, end: range.end }
      }
      const forgetDropSelection = () => {
        selectionBeforeDrop = null
        movedSelection = null
      }
      const beforeInput = (event: InputEvent) => {
        if (before.current?.composing || event.isComposing) return
        const range = selection(input, false)
        before.current = range

        if (!event.cancelable || event.defaultPrevented) return
        if (
          event.inputType !== 'insertText' &&
          event.inputType !== 'insertFromPaste' &&
          event.inputType !== 'insertFromDrop'
        )
          return
        const text = event.data ?? event.dataTransfer?.getData('text/plain')
        if (!text) {
          if (event.inputType === 'insertFromDrop') forgetDropSelection()
          return
        }

        // Rewriting input.value after a paste clears the browser's undo stack.
        const next =
          input.value.slice(0, range.start) +
          singleLineInsertion(text) +
          input.value.slice(range.end)
        if (next.length <= max) {
          if (event.inputType === 'insertFromDrop') forgetDropSelection()
          return
        }
        const accepted = limitTextEdit(input.value, next, max)
        if (accepted === null) {
          event.preventDefault()
          // Restore the pre-drop caret only for a rejected drop. A cancelled
          // drag must not reuse that range for ordinary typing.
          if (event.inputType === 'insertFromDrop') {
            restoreSelection(input, selectionBeforeDrop ?? range)
          }
        } else if (accepted !== next) clipNextInsertion(input, accepted.length)
        if (event.inputType === 'insertFromDrop') forgetDropSelection()
      }
      const drop = (event: DragEvent) => {
        const text = event.dataTransfer?.getData('text/plain')
        if (!text) return
        // Chromium inserts a drop at the pointer and does not replace the
        // target's old selection. A same-field move deletes that range first,
        // so the length stays the same and the limit still allows the move.
        const moving = movedSelection !== null && movedSelection.end > movedSelection.start
        const next = moving ? input.value : input.value + singleLineInsertion(text)
        // Cancel the drop itself. Preventing only beforeinput still lets a move
        // delete the selected text in the source field.
        if (limitTextEdit(input.value, next, max) === null) event.preventDefault()
      }
      const capComposition = (event: Event) => {
        const start = origin.current
        if (!start) return
        const data = singleLineInsertion(event instanceof CompositionEvent ? event.data : '')
        const next = start.value.slice(0, start.start) + data + start.value.slice(start.end)
        const accepted = limitTextEdit(start.value, next, max)
        // Use the current candidate, not the previous preedit. Composition can
        // replace 4097 ASCII with 4096 emoji before the browser commits.
        if (accepted !== null && accepted !== next) input.maxLength = accepted.length
        else input.removeAttribute('maxlength')
      }
      input.addEventListener('beforeinput', beforeInput)
      input.addEventListener('compositionupdate', capComposition)
      input.addEventListener('dragenter', rememberDropSelection)
      input.addEventListener('dragstart', rememberSelfDrag)
      input.addEventListener('drop', drop)
      // External drags fire dragend on the source, not on this field.
      document.addEventListener('dragend', forgetDropSelection)
      return () => {
        input.removeEventListener('beforeinput', beforeInput)
        input.removeEventListener('compositionupdate', capComposition)
        input.removeEventListener('dragenter', rememberDropSelection)
        input.removeEventListener('dragstart', rememberSelfDrag)
        input.removeEventListener('drop', drop)
        document.removeEventListener('dragend', forgetDropSelection)
        before.current = null
        origin.current = null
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
    if (input.maxLength !== -1) input.removeAttribute('maxlength')
    if (next !== null) {
      onValueChange(next)
      return
    }
    // Letting React reset the value after this handler would move the caret to the end.
    if (input.value !== value) input.value = value
    if (original) restoreSelection(input, original)
  }

  return {
    ref,
    value: preedit ?? value,
    onCompositionStart(event: CompositionEvent<HTMLInputElement>) {
      const input = event.currentTarget
      const range = selection(input, true)
      before.current = range
      origin.current = { value, start: range.start, end: range.end }
      // Changing selection direction ends Chromium's typing group without moving
      // the caret. Otherwise undoing the IME also removes the preceding typing.
      if (range.start === range.end && input.value) {
        const direction = range.direction === 'backward' ? 'forward' : 'backward'
        input.setSelectionRange(range.start, range.end, direction)
        input.setSelectionRange(range.start, range.end, range.direction)
      }
    },
    onChange(event: ChangeEvent<HTMLInputElement>) {
      const input = event.currentTarget
      if (before.current?.composing) {
        setPreedit(input.value)
        return
      }
      commit(input)
    },
    onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
      commit(event.currentTarget, event.data === '')
      setPreedit(null)
    },
  }
}
