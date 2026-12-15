import { ApiError } from '@/api/client'
import { refresh } from '@/api/auth'
import { getPushConfig, removePushSubscription, savePushSubscription } from '@/api/push'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

export interface Binding {
  owner: string
  epoch: number
}
type DeviceBinding = Binding & { revision?: string }
const DEVICE = 'tiding-web-push-v1'
const SCOPE = import.meta.env.BASE_URL
// A logout starts before the Auth coordinator finishes changing epoch. Do not
// allow an in-flight permission/PUT to restore the marker in that window.
const retiring = new Map<string, number>()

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
export function deviceBinding(write?: DeviceBinding | null): Promise<DeviceBinding | undefined> {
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

function current({ owner, epoch }: Binding) {
  return (
    (retiring.get(owner) ?? -1) < epoch &&
    getSharedRefreshCoordinator((signal) => refresh({ signal })).getSessionEpoch() === epoch
  )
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

function usesVapidKey(subscription: PushSubscription, encoded: string) {
  const key = subscription.options.applicationServerKey
  if (!key) return false
  const actual = new Uint8Array(key)
  const expected = vapidKey(encoded)
  return actual.length === expected.length && actual.every((byte, i) => byte === expected[i])
}

export async function pushStatus(session: Binding, token: string, signal: AbortSignal) {
  function checkSession() {
    if (!current(session) || signal.aborted) throw new Error('Session changed')
  }
  checkSession()
  const manager = (await getRegistration()).pushManager
  for (let attempt = 0; attempt < 2; attempt++) {
    // Snapshot the revision before asking the server. If another tab enrolls
    // while GET is in flight, its now-current endpoint was not in that reply.
    const before = await serial(async () => {
      checkSession()
      return {
        binding: await deviceBinding(),
        endpoint: (await manager.getSubscription())?.endpoint,
      }
    })
    // An HTTP check can stall; never hold the device lock needed by local logout.
    const config = await getPushConfig(token, signal)
    const status = await serial(async () => {
      checkSession()
      const saved = await deviceBinding()
      const subscription = await manager.getSubscription()
      if (
        saved?.owner !== before.binding?.owner ||
        saved?.epoch !== before.binding?.epoch ||
        saved?.revision !== before.binding?.revision ||
        subscription?.endpoint !== before.endpoint
      )
        return null
      if (!matches(saved, session) || !subscription || !config.enabled)
        return { active: false, retired: undefined }
      if (!Array.isArray(config.endpoint_hashes)) throw new Error('No push status')
      const active =
        usesVapidKey(subscription, config.public_key) &&
        config.endpoint_hashes.includes(await endpointHash(subscription.endpoint))
      // Revoked endpoints and keys cannot recover by themselves. Never prompt
      // on focus; the next explicit gesture will create a fresh subscription.
      if (!active && !signal.aborted && current(session)) {
        await deviceBinding(null)
        const removed = await subscription.unsubscribe().catch(() => false)
        return { active, retired: removed ? subscription.endpoint : undefined }
      }
      return { active, retired: undefined }
    })
    if (!status) continue
    if (status.retired) removeOnServer(token, status.retired)
    return { config, manager, active: status.active }
  }
  throw new Error('Subscription changed')
}

function removeOnServer(token: string, endpoint: string) {
  void removePushSubscription(token, endpoint, AbortSignal.timeout(5000)).catch(() => undefined)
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
  let registered = false
  try {
    await serial(async () => {
      if (!current(session)) throw new Error('Session changed')
      if ((await manager.getSubscription())?.endpoint !== sub.endpoint)
        throw new Error('Subscription changed')
    })
    // Keep permission and the potentially slow registration request out of the
    // shared browser lock so logout is not delayed behind a fetch or refresh.
    await registerForSession(session, token, sub)
    registered = true
    return await serial(async () => {
      if (!current(session) || (await manager.getSubscription())?.endpoint !== sub.endpoint)
        throw new Error('Subscription changed')
      if (!current(session)) throw new Error('Session changed')
      await deviceBinding({ ...session, revision: crypto.randomUUID() })
      return true
    })
  } catch (error) {
    await serial(async () => {
      const bound = await deviceBinding()
      // Do not tear down a successful activation from another tab or account.
      if (bound && (!matches(bound, session) || current(session))) return
      if ((await manager.getSubscription())?.endpoint !== sub.endpoint) return
      if (bound) await deviceBinding(null)
      await sub.unsubscribe().catch(() => undefined)
    }).catch(() => undefined)
    // A successful PUT can complete after this session ended. DELETE is
    // scoped to the login that registered it, never to the next account.
    if (registered && !current(session)) removeOnServer(token, sub.endpoint)
    throw error
  }
}

export async function disablePush(session: Binding, token: string) {
  const retired = await serial(async () => {
    if (!matches(await deviceBinding(), session)) return
    // Invalidate before any network/browser calls, even if the worker has been replaced.
    await deviceBinding(null)
    const reg = await getRegistration()
    const sub = await reg.pushManager.getSubscription()
    const close = reg
      .getNotifications()
      .then((list) => list.forEach((item) => item.close()))
      .catch(() => undefined)
    if (!sub) {
      await close
      return
    }
    const localRemoved = await sub.unsubscribe().catch(() => false)
    await close
    return { endpoint: sub.endpoint, localRemoved }
  })
  if (retired) {
    try {
      await removePushSubscription(token, retired.endpoint, AbortSignal.timeout(5000))
    } catch (error) {
      if (!retired.localRemoved) throw error
    }
  }
}

// Never delay Auth teardown or refresh another account on a stale 401.
export function releasePushSession(
  owner: string | null,
  epoch: number | null,
  token: string | null,
) {
  if (!owner || epoch === null || !token) return
  retiring.set(owner, Math.max(retiring.get(owner) ?? -1, epoch))
  if (typeof indexedDB !== 'undefined')
    void disablePush({ owner, epoch }, token).catch(() => undefined)
}
