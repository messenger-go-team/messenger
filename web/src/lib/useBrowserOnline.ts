import { useSyncExternalStore } from 'react'

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange)
  window.addEventListener('offline', onChange)
  return () => {
    window.removeEventListener('online', onChange)
    window.removeEventListener('offline', onChange)
  }
}

function readOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine
}

/** Browser connectivity only; being online does not mean the WebSocket is connected. */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribe, readOnline, () => true)
}
