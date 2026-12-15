import { useLayoutEffect, useRef } from 'react'
import { isAndroidTwa } from './twa'

type CloseWatcher = EventTarget & { destroy: () => void }
type WatcherWindow = Window & { CloseWatcher?: new () => CloseWatcher }
type Overlay = { priority: number; close: () => void }

const overlays = new Map<symbol, Overlay>()
let watcher: CloseWatcher | undefined

function syncWatcher() {
  if (!overlays.size) {
    watcher?.destroy()
    watcher = undefined
    return
  }
  if (watcher) return
  const BrowserWatcher = (window as WatcherWindow).CloseWatcher
  if (!BrowserWatcher) return
  const next = new BrowserWatcher()
  watcher = next
  next.addEventListener('close', () => {
    if (watcher !== next) return
    watcher = undefined
    const top = [...overlays.values()].reverse().sort((a, b) => b.priority - a.priority)[0]
    top?.close()
    queueMicrotask(syncWatcher)
  })
}

/** Only an open TWA overlay can consume a browser close request, never history by itself. */
export function useTwaBack(active: boolean, priority: number, close: () => void) {
  const callback = useRef(close)
  useLayoutEffect(() => {
    callback.current = close
  }, [close])
  useLayoutEffect(() => {
    if (!active || !isAndroidTwa()) return
    const id = Symbol()
    overlays.set(id, { priority, close: () => callback.current() })
    syncWatcher()
    return () => {
      overlays.delete(id)
      syncWatcher()
    }
  }, [active, priority])
}
