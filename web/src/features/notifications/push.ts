import { ApiError } from '@/api/client'
import { refresh } from '@/api/auth'
import { getPushConfig, removePushSubscription, savePushSubscription } from '@/api/push'
import { getSharedRefreshCoordinator } from '@/features/auth/refreshCoordinator'

export interface Binding {
  owner: string
  epoch: number
}
type DeviceBinding = Binding & { revision?: string; endpoint?: string }
type Retirement = Binding & {
  id: string
  // Older bindings only contain the login.
  endpoint?: string
  local: boolean
  server: boolean
}
const CLEANUP = 'pending-cleanup'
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
// stamp is only for comparison with delayed enrollments. Cleanup stores the
// login and endpoint required for retry, never tokens or subscription keys.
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

function pendingCleanup(): Promise<Retirement[]> {
  return deviceTransaction('readonly', (store) => {
    const read = store.get(CLEANUP)
    return () => read.result ?? []
  })
}

function updateCleanup(update: (items: Retirement[]) => Retirement[]): Promise<void> {
  return deviceTransaction('readwrite', (store) => {
    const read = store.get(CLEANUP)
    read.onsuccess = () => store.put(update(read.result ?? []), CLEANUP)
    return () => undefined
  })
}

function retireBinding(session: Binding, expected?: DeviceBinding, endpoint?: string) {
  // Commit revocation and cleanup together before touching browser or server.
  return deviceTransaction<void>('readwrite', (store) => {
    const active = store.get('active')
    const pending = store.get(CLEANUP)
    pending.onsuccess = () => {
      const bound: DeviceBinding | undefined = active.result
      if (!bound || !matches(bound, session) || (expected && bound.revision !== expected.revision))
        return
      const record: Retirement = {
        ...session,
        id: crypto.randomUUID(),
        endpoint: bound.endpoint ?? endpoint,
        local: true,
        server: true,
      }
      store.put([...(pending.result ?? []), record], CLEANUP)
      store.put(record.id, 'opt-out')
      store.delete('active')
    }
    return () => undefined
  })
}

function blocksEnrollment(items: Retirement[], endpoint: string | undefined) {
  // An HTTP timeout cannot prove DELETE did not reach the server. Require a
  // fresh browser endpoint instead of reusing one that may still be deleted.
  return items.some((item) => !item.endpoint || item.endpoint === endpoint)
}

function optOutStamp(): Promise<string | null> {
  return deviceTransaction('readonly', (store) => {
    const read = store.get('opt-out')
    return () => read.result ?? null
  })
}

function commitEnrollment(
  binding: DeviceBinding & { endpoint: string },
  stamp: string | null,
): Promise<boolean> {
  // The comparison and update share a read-write transaction. This also
  // protects the marker between tabs on browsers without Web Locks.
  return deviceTransaction('readwrite', (store) => {
    let accepted = false
    const read = store.get('opt-out')
    const pending = store.get(CLEANUP)
    pending.onsuccess = () => {
      if (
        (read.result ?? null) !== stamp ||
        blocksEnrollment(pending.result ?? [], binding.endpoint)
      )
        return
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
  cleanupPending?: boolean
  cleanupBlocksEnable?: boolean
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
  const manager = await getRegistration()
    .then((reg) => reg.pushManager)
    .catch(() => null)
  if (!manager) {
    checkSession()
    const active = matches(await deviceBinding(), session)
    const cleanupPending = (await pendingCleanup()).some((item) => matches(item, session))
    return { config: null, manager: null, active, cleanupPending }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    // Snapshot the revision before asking the server. If another tab enrolls
    // while GET is in flight, its now-current endpoint was not in that reply.
    const before = await serial(async () => {
      checkSession()
      const binding = await deviceBinding()
      const endpoint = (await manager.getSubscription())?.endpoint
      const pending = await pendingCleanup()
      return {
        binding,
        endpoint,
        cleanupPending:
          pending.some((item) => matches(item, session)) || blocksEnrollment(pending, endpoint),
        cleanupBlocksEnable: blocksEnrollment(pending, endpoint),
      }
    })
    // Publish the browser's independently verified switch even while the API
    // is stalled. Local opt-out must not wait for a successful HTTP request.
    const local = {
      config: null,
      manager,
      active: matches(before.binding, session) && !!before.endpoint,
      cleanupPending: before.cleanupPending,
      cleanupBlocksEnable: before.cleanupBlocksEnable,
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
        return { active: local.active, retired: false }
      const active =
        usesVapidKey(subscription, config.public_key) &&
        config.endpoint_hashes.includes(await endpointHash(subscription.endpoint))
      // Check the browser once more: subscribe itself needs a user gesture and
      // starts outside Web Locks. Never mutate a replacement endpoint.
      checkSession()
      if (!active && !signal.aborted) {
        if ((await manager.getSubscription())?.endpoint !== subscription.endpoint) return null
        checkSession()
        if (signal.aborted) return { active: local.active, retired: false }
        await retireBinding(session, saved, subscription.endpoint)
        return { active, retired: true }
      }
      return { active, retired: false }
    })
    if (!status) continue
    if (status.retired) {
      onLocal?.({ ...local, active: false, cleanupPending: true, cleanupBlocksEnable: true })
      await retryPushCleanup(session, token).catch(() => undefined)
      checkSession()
    }
    const pending = await pendingCleanup()
    return {
      config,
      manager,
      active: status.active,
      cleanupPending:
        pending.some((item) => matches(item, session)) ||
        blocksEnrollment(pending, before.endpoint),
      cleanupBlocksEnable: blocksEnrollment(pending, before.endpoint),
    }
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
  const initial = await started
  try {
    if (!initial) throw new Error('Push storage unavailable')
    // Registry compensation must wait for other PUTs to finish. This separate
    // lock does not delay revoking the local marker or displaying notifications.
    return await serialRegistry('shared', async () => {
      await serial(async () => {
        if (!current(session)) throw new Error('Session changed')
        if ((await manager.getSubscription())?.endpoint !== sub.endpoint)
          throw new Error('Subscription changed')
        if ((await optOutStamp()) !== initial.stamp) throw new Error('Push was disabled')
        if (blocksEnrollment(await pendingCleanup(), sub.endpoint))
          throw new PushCleanupPendingError()
      })
      await registerForSession(session, token, sub)
      registered = true
      return serial(async () => {
        if (!current(session) || (await manager.getSubscription())?.endpoint !== sub.endpoint)
          throw new Error('Subscription changed')
        if (!current(session)) throw new Error('Session changed')
        if (
          !(await commitEnrollment(
            { ...session, revision: crypto.randomUUID(), endpoint: sub.endpoint },
            initial.stamp,
          ))
        )
          throw new Error('Push was disabled')
        return true
      })
    })
  } catch (error) {
    await serial(async () => {
      const bound = await deviceBinding()
      // Do not tear down a successful activation from another tab or account.
      if (bound && (!matches(bound, session) || current(session))) return
      if (
        error instanceof PushCleanupPendingError ||
        blocksEnrollment(await pendingCleanup(), sub.endpoint)
      )
        return
      if ((await manager.getSubscription())?.endpoint !== sub.endpoint) return
      if (bound) await deviceBinding(null)
      await sub.unsubscribe().catch(() => undefined)
    }).catch(() => undefined)
    // A successful PUT can complete after this session ended. DELETE is
    // scoped to the login that registered it, never to the next account.
    if (registered && !current(session)) removeOnServer(token, sub.endpoint)
    else if (
      registered &&
      initial &&
      (await optOutStamp().catch(() => initial.stamp)) !== initial.stamp
    ) {
      // A replacement may have enrolled during opt-out; queue its exact
      // endpoint too. Without Web Locks the prior DELETE may already be in flight.
      await serial(async () => {
        const bound = await deviceBinding()
        if (bound && (!bound.endpoint || bound.endpoint === sub.endpoint)) return
        await updateCleanup((items) => {
          const prior = items.find(
            (item) => matches(item, session) && item.endpoint === sub.endpoint,
          )
          if (prior && navigator.locks) return items
          if (prior)
            return items.map((item) =>
              item.id === prior.id ? { ...item, id: crypto.randomUUID(), server: true } : item,
            )
          return [
            ...items,
            {
              ...session,
              id: crypto.randomUUID(),
              endpoint: sub.endpoint,
              local: true,
              server: true,
            },
          ]
        })
      }).catch(() => undefined)
      void retryPushCleanup(session, token).catch(() => undefined)
    }
    throw error
  }
}

export class PushCleanupPendingError extends Error {}

async function settleBrowserCleanup(
  id: string,
  session: Binding,
  releasing: boolean,
  attemptBrowser: boolean,
  closeNotices: boolean,
) {
  return serial(async () => {
    const saved = (await pendingCleanup()).find((value) => value.id === id)
    if (!saved || (!releasing && !current(session))) return
    const bound = await deviceBinding()
    if (bound && (!saved.endpoint || !bound.endpoint || bound.endpoint === saved.endpoint)) return
    let { endpoint, local } = saved
    if (local && attemptBrowser) {
      try {
        const reg = await getRegistration()
        const sub = await reg.pushManager.getSubscription()
        endpoint ??= sub?.endpoint
        // Persist the discovered legacy endpoint before attempting removal.
        if (endpoint !== saved.endpoint)
          await updateCleanup((items) =>
            items.map((value) => (value.id === saved.id ? { ...value, endpoint } : value)),
          )
        if (!sub || sub.endpoint !== endpoint) local = false
        else {
          const removed = await sub.unsubscribe().catch(() => false)
          local = !removed && (await reg.pushManager.getSubscription())?.endpoint === endpoint
        }
        if (closeNotices && !bound) {
          const notices = await reg.getNotifications().catch(() => [])
          if (!(await deviceBinding()) && (releasing || current(session)))
            notices.forEach((value) => value.close())
        }
      } catch {
        // A worker update or temporary browser failure is retryable.
      }
    }
    if (!local && saved.local)
      await updateCleanup((items) =>
        items.map((value) => (value.id === saved.id ? { ...value, local: false } : value)),
      )
    return { ...saved, endpoint, local }
  })
}

async function settleCleanup(
  session: Binding,
  token: string,
  releasing = false,
  triedInBrowser = new Set<string>(),
) {
  for (const original of await pendingCleanup()) {
    // A previous login can leave a browser subscription. Never send its
    // DELETE using the credentials of a replacement login.
    if (!matches(original, session) && releasing) continue
    const item = await settleBrowserCleanup(
      original.id,
      session,
      releasing,
      !triedInBrowser.has(original.id),
      false,
    )
    if (!item) continue
    let settled = !item.server || (!item.endpoint && !item.local)
    if (!settled && item.endpoint && matches(item, session) && (releasing || current(session))) {
      try {
        await removePushSubscription(token, item.endpoint, AbortSignal.timeout(5000))
        settled = true
      } catch {
        // Keep the endpoint even if browser removal already succeeded.
      }
    }
    // A newer login cannot authenticate the old DELETE. Still retire its
    // browser endpoint; the old row may remain until logout, expiry or pruning.
    if (!matches(item, session) && !releasing && current(session) && item.epoch < session.epoch)
      settled = true
    if (settled)
      await updateCleanup((items) =>
        items.flatMap((value) =>
          value.id !== item.id ? [value] : value.local ? [{ ...value, server: false }] : [],
        ),
      )
  }
  return (await pendingCleanup()).filter((item) => matches(item, session))
}

let cleanupRun:
  | {
      session: Binding
      token: string
      trailing: boolean
      work: Promise<boolean>
    }
  | undefined

export function retryPushCleanup(
  session: Binding,
  token: string,
  onRecovery = false,
): Promise<boolean> {
  if (!current(session)) return Promise.resolve(false)
  if (cleanupRun && matches(cleanupRun.session, session)) {
    cleanupRun.trailing ||= onRecovery || cleanupRun.token !== token
    cleanupRun.token = token
    return cleanupRun.work
  }
  const run = { session, token, trailing: false, work: Promise.resolve(false) }
  async function attempt() {
    if (!(await pendingCleanup()).length || !current(session)) return false
    // REGISTERING -> DEVICE is also the enrollment order. Never hold the
    // worker's DEVICE lock across the server DELETE.
    return serialRegistry('exclusive', async () => {
      await settleCleanup(session, run.token)
      return (await pendingCleanup()).length > 0
    })
  }
  run.work = attempt()
    .then((pending) => (pending && run.trailing ? attempt() : pending))
    .finally(() => {
      if (cleanupRun === run) cleanupRun = undefined
    })
  cleanupRun = run
  return run.work
}

export async function disablePush(session: Binding, token: string, releasing = false) {
  await serial(() => retireBinding(session))
  const triedInBrowser = new Set<string>()
  for (const item of await pendingCleanup()) {
    if (!item.local || !matches(item, session)) continue
    await settleBrowserCleanup(item.id, session, releasing, true, true)
    triedInBrowser.add(item.id)
  }
  const work = () => settleCleanup(session, token, releasing, triedInBrowser)
  let remaining: Retirement[] | null
  if (navigator.locks) {
    // Opt-out must not wait on a stalled PUT; queue its cleanup behind it.
    remaining = await navigator.locks.request(REGISTERING, { ifAvailable: true }, (lock) =>
      lock ? work() : Promise.resolve(null),
    )
    if (!remaining) void serialRegistry('exclusive', work).catch(() => undefined)
  } else remaining = await work()
  if (!remaining || remaining.some((item) => item.local && item.server))
    throw new PushCleanupPendingError()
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
    void disablePush({ owner, epoch }, token, true).catch(() => undefined)
}
