import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import {
  enablePush,
  disablePush,
  pushStatus,
  deviceBinding,
  vapidKey,
  releasePushSession,
} from './push'
import {
  getSharedRefreshCoordinator,
  resetSharedRefreshCoordinatorForTests,
} from '../auth/refreshCoordinator'

const key = btoa(String.fromCharCode(4, ...Array(64).fill(255)))
  .replaceAll('/', '_')
  .replaceAll('=', '')
const session = { owner: 'alice', epoch: 0 }

afterEach(() => {
  vi.restoreAllMocks()
  resetSharedRefreshCoordinatorForTests()
  vi.unstubAllGlobals()
})

describe('Web Push activation', () => {
  it('validates the public VAPID key before asking for permission', () => {
    expect(vapidKey(key)).toHaveLength(65)
    expect(() => vapidKey('bad')).toThrow()
  })

  it('subscribes synchronously on the gesture and never posts credentials after rejection', async () => {
    vi.stubGlobal('Notification', { permission: 'default' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const subscribe = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const activation = enablePush(session, 'unused', key, { subscribe } as unknown as PushManager)
    expect(subscribe).toHaveBeenCalledExactlyOnceWith({
      userVisibleOnly: true,
      applicationServerKey: vapidKey(key),
    })
    await expect(activation).resolves.toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not re-prompt a browser that denied permission or use a stale login', async () => {
    vi.stubGlobal('Notification', { permission: 'denied' })
    const subscribe = vi.fn()
    const manager = { subscribe } as unknown as PushManager
    await expect(enablePush(session, 'unused', key, manager)).resolves.toBe(false)
    vi.stubGlobal('Notification', { permission: 'granted' })
    await expect(enablePush({ ...session, epoch: 9000 }, 'unused', key, manager)).resolves.toBe(
      false,
    )
    expect(subscribe).not.toHaveBeenCalled()
  })
})

// Minimal async IDB double. The service worker uses the same 'active' marker.
function device() {
  let marker: unknown
  vi.stubGlobal('indexedDB', {
    open() {
      const req = {
        onsuccess: () => {},
        result: {
          close() {},
          transaction() {
            const tx = {
              oncomplete: () => {},
              objectStore: () => ({
                get: () => ({ result: marker }),
                put: (value: unknown) => {
                  marker = value
                },
                delete: () => {
                  marker = undefined
                },
              }),
            }
            queueMicrotask(() => tx.oncomplete())
            return tx
          },
        },
      }
      queueMicrotask(() => req.onsuccess())
      return req
    },
  })
  vi.stubGlobal('Notification', { permission: 'granted' })
  vi.stubGlobal('crypto', webcrypto)
  const subscription = {
    endpoint: 'https://example.invalid/synthetic',
    options: { applicationServerKey: vapidKey(key).buffer },
    toJSON: () => ({ keys: { auth: 'fake-auth', p256dh: 'fake-key' } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  }
  const manager = {
    subscribe: vi.fn().mockResolvedValue(subscription),
    getSubscription: vi.fn().mockResolvedValue(subscription),
  } as unknown as PushManager
  const scope = new URL(import.meta.env.BASE_URL, location.href).href
  const closeNotice = vi.fn()
  const reg = {
    scope,
    active: { scriptURL: new URL('sw.js', scope).href },
    pushManager: manager,
    getNotifications: async () => [{ close: closeNotice }],
  }
  let locked = Promise.resolve<void>(undefined)
  const locks = {
    request<T>(_name: string, operation: () => Promise<T>) {
      const queued = locked.then(operation)
      locked = queued.then(
        () => undefined,
        () => undefined,
      )
      return queued
    },
  }
  vi.stubGlobal('navigator', { locks, serviceWorker: { getRegistration: async () => reg } })
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  return { request, manager, subscription, closeNotice }
}

describe('server-backed push state', () => {
  it('reuses the granted subscription for one same-session refresh on an expired first PUT', async () => {
    const { request, manager, subscription } = device()
    const coordinator = getSharedRefreshCoordinator(vi.fn())
    const renew = vi.spyOn(coordinator, 'requestRefreshForEpoch').mockResolvedValue({
      access_token: 'new',
      token_type: 'Bearer',
      expires_in: 900,
    })
    request
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(enablePush(session, 'old', key, manager)).resolves.toBe(true)
    expect(renew).toHaveBeenCalledExactlyOnceWith(session.epoch, { rejectedAccessToken: 'old' })
    expect(
      request.mock.calls.map(([, opt]) => [opt.method, opt.headers.get('Authorization')]),
    ).toEqual([
      ['PUT', 'Bearer old'],
      ['PUT', 'Bearer new'],
    ])
    expect(manager.subscribe).toHaveBeenCalledOnce()
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    await expect(deviceBinding()).resolves.toMatchObject(session)
  })
  it('does not retry the old subscription if a user changes during refresh', async () => {
    const { request, manager } = device()
    const coordinator = getSharedRefreshCoordinator(vi.fn())
    vi.spyOn(coordinator, 'requestRefreshForEpoch').mockImplementation(async () => {
      vi.spyOn(coordinator, 'getSessionEpoch').mockReturnValue(1)
      return { access_token: 'other', token_type: 'Bearer', expires_in: 900 }
    })
    request.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(enablePush(session, 'old', key, manager)).rejects.toThrow('Session changed')
    expect(request).toHaveBeenCalledOnce()
    await expect(deviceBinding()).resolves.toBeUndefined()
  })
  it('rechecks this endpoint on the server and retires a pruned endpoint without prompting', async () => {
    const { request, manager, subscription } = device()
    const hash = createHash('sha256').update(subscription.endpoint).digest('hex')
    const response = (hashes: string[]) =>
      Response.json({ enabled: true, public_key: key, endpoint_hashes: hashes })
    request.mockResolvedValueOnce(response([hash])).mockResolvedValueOnce(response([]))
    await deviceBinding(session)
    const check = () => pushStatus(session, 'bearer', new AbortController().signal)
    await expect(check()).resolves.toMatchObject({ active: true })
    await expect(check()).resolves.toMatchObject({ active: false })
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(manager.subscribe).not.toHaveBeenCalled()
    await expect(deviceBinding()).resolves.toBeUndefined()
  })
  it('does not destroy a working subscription on transient server failure', async () => {
    const { request, subscription } = device()
    await deviceBinding(session)
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    const show = vi.fn()
    await expect(
      pushStatus(session, 'bearer', new AbortController().signal, show),
    ).resolves.toMatchObject({ config: null, active: true })
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ config: null, active: true }))
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    await expect(deviceBinding()).resolves.toEqual(session)
    request.mockRejectedValueOnce(new Error('offline'))
    await expect(disablePush(session, 'bearer')).resolves.toBeUndefined()
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    await expect(deviceBinding()).resolves.toBeUndefined()
  })
  it('an old VAPID gesture cannot tear down the new key activated by another tab', async () => {
    const { request, manager, subscription } = device()
    const oldKey = btoa(String.fromCharCode(4, ...Array(64).fill(17))).replaceAll('=', '')
    const hash = createHash('sha256').update(subscription.endpoint).digest('hex')
    const currentConfig = () =>
      Response.json({ enabled: true, public_key: key, endpoint_hashes: [hash] })
    let rejectOld!: (reason: unknown) => void
    vi.mocked(manager.subscribe).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject
        }),
    )
    request
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(currentConfig())
    const oldTab = enablePush(session, 'bearer', oldKey, manager)
    await expect(enablePush(session, 'bearer', key, manager)).resolves.toBe(true)
    const validBinding = await deviceBinding()
    rejectOld(new DOMException('Stale VAPID key', 'InvalidStateError'))
    await expect(oldTab).resolves.toBe(true)
    expect(await deviceBinding()).toEqual(validBinding)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect(manager.subscribe).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.map(([, options]) => options.method)).toEqual(['PUT', undefined])
  })

  it('does not unsubscribe after InvalidStateError when the authoritative check fails', async () => {
    const { request, manager, subscription } = device()
    await deviceBinding(session)
    vi.mocked(manager.subscribe).mockRejectedValueOnce(
      new DOMException('Stale key', 'InvalidStateError'),
    )
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(enablePush(session, 'bearer', key, manager)).rejects.toMatchObject({
      name: 'InvalidStateError',
    })
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    await expect(deviceBinding()).resolves.toEqual(session)
  })

  it('marks a rotated VAPID key off even when the server still knows the endpoint', async () => {
    const { request, manager, subscription } = device()
    const otherKey = btoa(String.fromCharCode(4, ...Array(64).fill(17))).replaceAll('=', '')
    const hash = createHash('sha256').update(subscription.endpoint).digest('hex')
    await deviceBinding(session)
    request
      .mockResolvedValueOnce(
        Response.json({ enabled: true, public_key: otherKey, endpoint_hashes: [hash] }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(
      pushStatus(session, 'bearer', new AbortController().signal),
    ).resolves.toMatchObject({
      active: false,
      config: { public_key: otherKey },
    })
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(manager.subscribe).not.toHaveBeenCalled()
    expect(request.mock.calls[1][1].method).toBe('DELETE')
    await expect(deviceBinding()).resolves.toBeUndefined()
  })

  it('revokes the binding and browser subscription without waiting for a stalled status GET', async () => {
    const { request, subscription, closeNotice } = device()
    const login = { ...session, owner: 'logout-test' }
    await deviceBinding(login)
    let resolveStatus!: (response: Response) => void
    request
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveStatus = resolve
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const status = pushStatus(login, 'bearer', new AbortController().signal)
    const settled = expect(status).rejects.toThrow('Session changed')
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    releasePushSession(login.owner, login.epoch, 'bearer')
    await vi.waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    expect(closeNotice).toHaveBeenCalledOnce()
    await expect(deviceBinding()).resolves.toBeUndefined()
    resolveStatus(Response.json({ enabled: true, public_key: key, endpoint_hashes: [] }))
    await settled
  })

  it('does not restore the binding if logout occurs while enrolling the endpoint', async () => {
    const { request, manager, subscription } = device()
    const login = { ...session, owner: 'pending-enrollment' }
    let resolvePut!: (response: Response) => void
    request
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolvePut = resolve
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const pending = enablePush(login, 'bearer', key, manager)
    const settled = expect(pending).rejects.toThrow('Subscription changed')
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    releasePushSession(login.owner, login.epoch, 'bearer')
    resolvePut(new Response(null, { status: 204 }))
    await settled
    await expect(deviceBinding()).resolves.toBeUndefined()
    expect(subscription.unsubscribe).toHaveBeenCalledOnce()
    expect(request.mock.calls[1][1].method).toBe('DELETE')
  })
  it('does not retire a freshly enabled endpoint using an older pending GET response', async () => {
    const { request, manager, subscription } = device()
    const hash = createHash('sha256').update(subscription.endpoint).digest('hex')
    let resolveStatus!: (response: Response) => void
    request
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveStatus = resolve
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({ enabled: true, public_key: key, endpoint_hashes: [hash] }),
      )
    const pending = pushStatus(session, 'bearer', new AbortController().signal)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    await expect(enablePush(session, 'bearer', key, manager)).resolves.toBe(true)
    resolveStatus(Response.json({ enabled: true, public_key: key, endpoint_hashes: [] }))
    await expect(pending).resolves.toMatchObject({ active: true })
    expect(request.mock.calls.map(([, options]) => options.method)).toEqual([
      undefined,
      'PUT',
      undefined,
    ])
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })
})
