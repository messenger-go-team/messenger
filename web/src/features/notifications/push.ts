import { ApiError } from '@/api/client'
import { refresh } from '@/api/auth'
import { getPushConfig, removePushSubscription, savePushSubscription } from '@/api/push'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

export interface Binding {
  owner: string
  epoch: number
}
const DEVICE = 'tiding-web-push-v1'
const SCOPE = import.meta.env.BASE_URL

export function supportsPush() {
  return (
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window &&
    typeof indexedDB !== 'undefined'
  )
}

// The same marker gates SW delivery after logout. No tokens, subscription keys,
// message IDs, sender names or notification content in client storage.
export function deviceBinding(write?: Binding | null): Promise<Binding | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DEVICE, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('device')
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new Error('Push storage blocked'))
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('device', write === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('device')
      const req =
        write === undefined
          ? store.get('active')
          : write === null
            ? store.delete('active')
            : store.put(write, 'active')
      tx.oncomplete = () => {
        db.close()
        resolve(write === undefined ? req.result : undefined)
      }
      tx.onabort = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}

function matches(saved: Binding | undefined, session: Binding) {
  return saved?.owner === session.owner && saved.epoch === session.epoch
}

function current({ epoch }: Binding) {
  return getSharedRefreshCoordinator((signal) => refresh({ signal })).getSessionEpoch() === epoch
}

async function serial<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(DEVICE, work)
  return work()
}

async function getRegistration() {
  const reg = await navigator.serviceWorker.getRegistration(SCOPE)
  if (
    !reg?.active ||
    reg.scope !== new URL(SCOPE, location.href).href ||
    reg.active.scriptURL !== new URL('sw.js', reg.scope).href
  )
    throw new Error('Waiting for Tiding SW')
  return reg
}

async function endpointHash(endpoint: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function pushStatus(session: Binding, token: string, signal: AbortSignal) {
  return serial(async () => {
    if (!current(session) || signal.aborted) throw new Error('Session changed')
    const [reg, config] = await Promise.all([getRegistration(), getPushConfig(token, signal)])
    const manager = reg.pushManager
    const saved = await deviceBinding()
    const subscription = await manager.getSubscription()
    if (!matches(saved, session) || !subscription) return { config, manager, active: false }
    if (!Array.isArray(config.endpoint_hashes)) throw new Error('No push status')
    const active = config.endpoint_hashes.includes(await endpointHash(subscription.endpoint))
    // The provider may have retired this endpoint (404/410). Never recreate a
    // consent prompt on focus. Free it so the next click gets a fresh endpoint.
    if (!active && config.enabled && !signal.aborted && current(session)) {
      await deviceBinding(null)
      await subscription.unsubscribe()
    }
    return { config, manager, active }
  })
}

async function registerForSession(session: Binding, token: string, sub: PushSubscription) {
  const send = (bearer: string) => savePushSubscription(bearer, sub, AbortSignal.timeout(10000))
  try {
    await send(token)
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401 || !current(session)) throw error
    // The permission prompt may outlive the access token. Retry the same
    // subscription once without re-prompting or touching another login.
    const coordinator = getSharedRefreshCoordinator((signal) => refresh({ signal }))
    const renewed = await coordinator.requestRefreshForEpoch(session.epoch, {
      rejectedAccessToken: token,
    })
    if (!current(session)) throw new Error('Session changed', { cause: error })
    await send(renewed.access_token)
  }
}

export function vapidKey(encoded: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
    c.charCodeAt(0),
  )
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('Invalid public key')
  return bytes
}

// PushManager.subscribe itself prompts. No permission request, fetch,
// registration lookup or cross-tab lock may consume the gesture first (iOS).
export async function enablePush(
  session: Binding,
  token: string,
  key: string,
  manager: PushManager,
) {
  if (Notification.permission === 'denied' || !current(session)) return false
  let sub: PushSubscription
  try {
    sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKey(key) })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotAllowedError') return false
    if (error instanceof DOMException && error.name === 'InvalidStateError') {
      // For example, a VAPID rotation. A fresh subscription requires a new gesture.
      await serial(async () => {
        if (!current(session)) return
        const stale = await manager.getSubscription()
        if (stale) await stale.unsubscribe()
        await deviceBinding(null)
      })
    }
    throw error
  }
  return serial(async () => {
    if (!current(session)) return false
    // A logout, competing tab or rotation can retire the endpoint while permission is pending.
    if ((await manager.getSubscription())?.endpoint !== sub.endpoint)
      throw new Error('Subscription changed')
    try {
      await registerForSession(session, token, sub)
      if (!current(session)) throw new Error('Session changed')
      await deviceBinding(session)
      return true
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) await deviceBinding(null)
      await sub.unsubscribe().catch(() => undefined)
      throw error
    }
  })
}

export async function disablePush(session: Binding, token: string) {
  await serial(async () => {
    if (!matches(await deviceBinding(), session)) return
    // Invalidate before any network/browser calls, even if the worker has been replaced.
    await deviceBinding(null)
    const reg = await getRegistration()
    const sub = await reg.pushManager.getSubscription()
    const close = reg
      .getNotifications()
      .then((list) => list.forEach((item) => item.close()))
      .catch(() => undefined)
    if (sub) {
      const removed = await Promise.allSettled([
        sub.unsubscribe(),
        removePushSubscription(token, sub.endpoint, AbortSignal.timeout(5000)),
      ])
      if (removed.every((result) => result.status === 'rejected'))
        throw new Error('Could not unsubscribe')
    }
    await close
  })
}

// Never delay Auth teardown or refresh another account on a stale 401.
export function releasePushSession(
  owner: string | null,
  epoch: number | null,
  token: string | null,
) {
  if (!owner || epoch === null || !token || !supportsPush()) return
  void disablePush({ owner, epoch }, token).catch(() => undefined)
}
