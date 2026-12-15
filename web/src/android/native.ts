import { useLayoutEffect, useRef } from 'react'

const MAX_BYTES = 64 * 1024 * 1024
const CHUNK = 48 * 1024
const ORIGIN = 'https://staging.tidingm.ru'
const READY_EVENT = 'tiding.android-port.v1'
const BACK_EVENT = 'tiding.android-back.v1'

type Response = { id: string; status: 'ok' | 'cancelled' | 'error' }
type Payload =
  | { action: 'begin'; id: string; name: string; mime: string; size: number }
  | { action: 'chunk'; id: string; bytes: string }
  | { action: 'save' | 'cancel'; id: string }
type Pending = {
  id: string
  succeed: (value: Response['status']) => void
  fail: () => void
}

let port: MessagePort | undefined
let pending: Pending | undefined
let busy = false
const backHandlers = new Map<symbol, { priority: number; close: () => void }>()

export function installAndroidIntegration() {
  window.addEventListener('message', (event) => {
    // Android's postWebMessage creates a native message, not a document-origin event.
    // The local page is the only main frame permitted; no frames/windows are used.
    if (
      location.origin !== ORIGIN ||
      (location.pathname !== '/android-pilot' &&
        !location.pathname.startsWith('/android-pilot/')) ||
      event.source !== null ||
      event.data !== READY_EVENT ||
      event.ports.length !== 1
    )
      return
    pending?.fail()
    port?.close()
    port = event.ports[0]
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== 'string' || data.length > 200) return
      try {
        const response = JSON.parse(data) as Partial<Response>
        if (response.id !== pending?.id) return
        if (
          response.status === 'ok' ||
          response.status === 'cancelled' ||
          response.status === 'error'
        ) {
          pending?.succeed(response.status)
        }
      } catch {
        // Ignore invalid packets; the request still has a deadline.
      }
    }
  })
  window.addEventListener(BACK_EVENT, (event) => {
    if (!event.cancelable) return
    const top = [...backHandlers.values()].sort((a, b) => b.priority - a.priority)[0]
    if (top) {
      event.preventDefault()
      top.close()
    }
  })
}

/** Only a mounted, currently open overlay can consume native Back. */
export function useAndroidBack(active: boolean, priority: number, close: () => void) {
  const closeRef = useRef(close)
  useLayoutEffect(() => {
    closeRef.current = close
  }, [close])
  useLayoutEffect(() => {
    if (import.meta.env.MODE !== 'android' || !active) return
    const key = Symbol()
    backHandlers.set(key, { priority, close: () => closeRef.current() })
    return () => {
      backHandlers.delete(key)
    }
  }, [active, priority])
}

function ask(channel: MessagePort, payload: Payload, signal: AbortSignal, timeout: number) {
  return new Promise<Response['status']>((resolve, reject) => {
    signal.throwIfAborted()
    const clean = () => {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      if (pending?.id === payload.id) pending = undefined
    }
    const fail = () => {
      clean()
      reject(new Error('Android save did not finish'))
    }
    const timer = window.setTimeout(fail, timeout)
    pending = {
      id: payload.id,
      succeed: (result) => {
        clean()
        resolve(result)
      },
      fail,
    }
    signal.addEventListener('abort', fail, { once: true })
    try {
      channel.postMessage(JSON.stringify(payload))
    } catch {
      fail()
    }
  })
}

/** Network and bearer credentials stay in React; native receives only bounded document bytes. */
export async function saveAndroidAttachment(
  blob: Blob,
  name: string,
  mime: string,
  signal: AbortSignal,
) {
  const channel = port
  if (!channel || busy || blob.size < 1 || blob.size > MAX_BYTES) {
    throw new Error('Android save unavailable')
  }
  busy = true
  const id = crypto.randomUUID()
  const exchange = (payload: Payload, timeout = 20_000) => ask(channel, payload, signal, timeout)
  try {
    if ((await exchange({ action: 'begin', id, name, mime, size: blob.size })) !== 'ok') {
      throw new Error('Android save unavailable')
    }
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer())
      const base64 = btoa(String.fromCharCode(...bytes))
      if ((await exchange({ action: 'chunk', id, bytes: base64 })) !== 'ok') {
        throw new Error('Android save failed')
      }
    }
    const result = await exchange({ action: 'save', id }, 10 * 60_000)
    if (result === 'error') throw new Error('Android save failed')
    // Closing the Android file chooser is not a download error.
  } catch (error) {
    try {
      channel.postMessage(JSON.stringify({ action: 'cancel', id } satisfies Payload))
    } catch {
      /* closed */
    }
    throw error
  } finally {
    busy = false
  }
}
