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
const REGISTERING = DEVICE + ':registering'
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

// The same active marker gates SW delivery after logout. The separate opt-out
// stamp is only for atomic comparison with delayed enrollments. Neither stores
// tokens, subscription keys, message IDs, sender names or notification content.
function deviceTransaction<T>(
  mode: IDBTransactionMode,
  begin: (store: IDBObjectStore) => () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DEVICE, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('device')
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new Error('Push storage blocked'))
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('device', mode)
      const result = begin(tx.objectStore('device'))
      tx.oncomplete = () => {
        db.close()
        resolve(result())
      }
      tx.onabort = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}
export function deviceBinding(write?: DeviceBinding | null): Promise<DeviceBinding | undefined> {
  return deviceTransaction(write === undefined ? 'readonly' : 'readwrite', (store) => {
    if (write === undefined) {
      const read = store.get('active')
      return () => read.result
    }
    if (write === null) {
      store.put(crypto.randomUUID(), 'opt-out')
      store.delete('active')
    } else {
      store.put(write, 'active')
    }
    return () => undefined
  })
}

function optOutStamp(): Promise<string | null> {
  return deviceTransaction('readonly', (store) => {
    const read = store.get('opt-out')
    return () => read.result ?? null
  })
}

function commitEnrollment(binding: DeviceBinding, stamp: string | null): Promise<boolean> {
  // The comparison and update share a read-write transaction. This also
  // protects the marker between tabs on browsers without Web Locks.
  return deviceTransaction('readwrite', (store) => {
    let accepted = false
    const read = store.get('opt-out')
    read.onsuccess = () => {
      if ((read.result ?? null) !== stamp) return
      store.put(binding, 'active')
      accepted = true
    }
    return () => accepted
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

async function serialRegistry<T>(mode: LockMode, work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(REGISTERING, { mode }, work)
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

export interface PushStatus {
  config: Awaited<ReturnType<typeof getPushConfig>> | null
  manager: PushManager | null
  active: boolean
}

async function currentPushConfig(token: string, signal: AbortSignal) {
  try {
    const config = await getPushConfig(token, signal)
    if (typeof config.enabled !== 'boolean' || !Array.isArray(config.endpoint_hashes)) return null
    if (config.enabled) vapidKey(config.public_key)
    return config
  } catch {
    // Network, server and malformed responses cannot revoke local consent.
    return null
  }
}

export async function pushStatus(
  session: Binding,
  token: string,
  signal: AbortSignal,
  onLocal?: (status: PushStatus) => void,
): Promise<PushStatus> {
  function checkSession() {
    if (!current(session)) throw new Error('Session changed')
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
    // Publish the browser's independently verified switch even while the API
    // is stalled. Local opt-out must not wait for a successful HTTP request.
    const local = {
      config: null,
      manager,
      active: matches(before.binding, session) && !!before.endpoint,
    }
    onLocal?.(local)
    if (signal.aborted) return local
    const config = await currentPushConfig(token, signal)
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
      if (!config || !config.enabled || !local.active || !subscription)
        return { active: local.active, retired: undefined }
      const active =
        usesVapidKey(subscription, config.public_key) &&
        config.endpoint_hashes.includes(await endpointHash(subscription.endpoint))
      // Check the browser once more: subscribe itself needs a user gesture and
      // starts outside Web Locks. Never mutate a replacement endpoint.
      checkSession()
      if (!active && !signal.aborted) {
        if ((await manager.getSubscription())?.endpoint !== subscription.endpoint) return null
        checkSession()
        if (signal.aborted) return { active: local.active, retired: undefined }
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
  // Start the read without awaiting it: subscribe must run on the user gesture.
  const started = optOutStamp()
    .then((stamp) => ({ stamp }))
    .catch(() => null)
  let sub: PushSubscription
  try {
    sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKey(key) })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotAllowedError') return false
    if (error instanceof DOMException && error.name === 'InvalidStateError') {
      // What failed may be this tab's stale key, not another tab's working
      // subscription. Only fresh, snapshot-checked server data can retire it.
      const initial = await started
      if (initial && (await optOutStamp()) === initial.stamp) {
        const status = await pushStatus(session, token, AbortSignal.timeout(10000)).catch(
          () => null,
        )
        if (
          status?.config?.enabled &&
          status.active &&
          current(session) &&
          (await optOutStamp()) === initial.stamp
        )
          return true
      }
      // A replacement can only be created on another explicit user gesture.
    }
    throw error
  }
  let registered = false
  let retiredByOptOut = false
  try {
    const initial = await started
    if (!initial) throw new Error('Push storage unavailable')
    // Registry compensation must wait for other PUTs to finish. This separate
    // lock does not delay revoking the local marker or displaying notifications.
    return await serialRegistry('shared', async () => {
      await serial(async () => {
        if (!current(session)) throw new Error('Session changed')
        if ((await manager.getSubscription())?.endpoint !== sub.endpoint)
          throw new Error('Subscription changed')
        if ((await optOutStamp()) !== initial.stamp) throw new Error('Push was disabled')
      })
      await registerForSession(session, token, sub)
      registered = true
      return serial(async () => {
        if (!current(session) || (await manager.getSubscription())?.endpoint !== sub.endpoint)
          throw new Error('Subscription changed')
        if (!current(session)) throw new Error('Session changed')
        if (
          !(await commitEnrollment({ ...session, revision: crypto.randomUUID() }, initial.stamp))
        ) {
          retiredByOptOut = true
          throw new Error('Push was disabled')
        }
        return true
      })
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
    else if (registered && retiredByOptOut) {
      // The late PUT can recreate the server row after another tab's DELETE.
      // Let newer opt-ins publish first; never delete one that did succeed.
      void serialRegistry('exclusive', async () => {
        if (!current(session) || (await deviceBinding())) return
        await removePushSubscription(token, sub.endpoint, AbortSignal.timeout(5000))
      }).catch(() => undefined)
    }
    throw error
  }
}

export class PushCleanupPendingError extends Error {}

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
  if (!retired) return
  const removeIfStillOff = async () => {
    if (await deviceBinding()) return
    await removePushSubscription(token, retired.endpoint, AbortSignal.timeout(5000))
  }
  try {
    if (!navigator.locks) {
      // The persisted marker still protects local privacy without Web Locks.
      // Ordering of remote requests across tabs is best effort in this case.
      await removeIfStillOff()
      return
    }
    const removed = await navigator.locks.request(
      REGISTERING,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return false
        await removeIfStillOff()
        return true
      },
    )
    if (!removed) {
      // Never make a user's local opt-out wait behind a pending enrollment.
      void serialRegistry('exclusive', removeIfStillOff).catch(() => undefined)
      if (!retired.localRemoved) throw new PushCleanupPendingError()
    }
  } catch {
    if (!retired.localRemoved) throw new PushCleanupPendingError()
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
