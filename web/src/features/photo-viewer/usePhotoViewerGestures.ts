import { useRef, type MouseEvent, type TouchEvent } from 'react'

export function isTouchLayout() {
  return window.matchMedia?.('(pointer: coarse)').matches ?? false
}

export function usePhotoViewerGestures({
  onDismiss,
  onMove,
  dismissOnAnyTouch = false,
}: {
  onDismiss: () => void
  onMove?: (step: -1 | 1) => void
  dismissOnAnyTouch?: boolean
}) {
  const touch = useRef<{ id: number; x: number; y: number } | null>(null)
  const suppressTap = useRef(false)

  function onTouchStart(event: TouchEvent) {
    const start = event.touches[0]
    suppressTap.current = event.touches.length !== 1
    touch.current =
      event.touches.length === 1 && start
        ? { id: start.identifier, x: start.clientX, y: start.clientY }
        : null
  }

  function onTouchCancel() {
    touch.current = null
    suppressTap.current = true
  }

  function onTouchMove(event: TouchEvent) {
    const start = touch.current
    const point = event.touches[0]
    if (!start || event.touches.length !== 1 || !point || point.identifier !== start.id) {
      onTouchCancel()
      return
    }
    if (Math.hypot(point.clientX - start.x, point.clientY - start.y) >= 12) {
      suppressTap.current = true
    }
  }

  function onTouchEnd(event: TouchEvent) {
    const start = touch.current
    touch.current = null
    if (!start || event.touches.length) return
    const end = Array.from(event.changedTouches).find((item) => item.identifier === start.id)
    if (!end) return
    const dx = end.clientX - start.x
    const dy = end.clientY - start.y
    if (Math.hypot(dx, dy) >= 12) suppressTap.current = true
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      onMove?.(dx < 0 ? 1 : -1)
    } else if ((dismissOnAnyTouch || isTouchLayout()) && dy >= 80 && dy > Math.abs(dx) * 1.7) {
      onDismiss()
    }
  }

  function shouldSuppressTap(event: MouseEvent<HTMLButtonElement>) {
    const clickType = 'pointerType' in event.nativeEvent ? event.nativeEvent.pointerType : null
    // A drag starting on an edge can be followed by a synthetic click. Keyboard and
    // assistive-technology activation, which has detail 0, must still work.
    return Boolean(
      event.detail && suppressTap.current && (clickType === 'touch' || isTouchLayout()),
    )
  }

  function reset() {
    touch.current = null
    suppressTap.current = false
  }

  return {
    touchBindings: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel },
    shouldSuppressTap,
    reset,
  }
}
