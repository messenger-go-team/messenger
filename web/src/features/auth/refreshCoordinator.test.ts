import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccessTokenResponse } from '@/api/auth'
import { ApiError } from '@/api/client'
import {
  createMemoryRefreshStore,
  createRefreshCoordinator,
  RefreshCancelledError,
  RefreshFinalError,
  RefreshTimeoutError,
  type BroadcastChannelLike,
  type RefreshCoordinatorMessage,
  type RefreshSharedStore,
} from '@/features/auth/refreshCoordinator'

const REFRESH_LOCK = 'messenger:auth-refresh'
const CHANNEL_LOCK = 'messenger:auth-refresh-channel'

function session(token: string): AccessTokenResponse {
  return { token_type: 'Bearer', access_token: token, expires_in: 900 }
}

/** Общий exclusive lock с поддержкой AbortSignal (очередь + отмена ожидания). */
function createSerialLockManager(lockOptions?: {
  /** Задержка перед запуском callback после получения lock (по порядковому номеру grant). */
  delayGrantedCallbackMs?: (grantIndex: number) => number
  rejectRequest?: (name: string, hasSignal: boolean) => boolean
}) {
  const tails = new Map<string, Promise<void>>()
  const held = new Set<string>()
  let grantIndex = 0
  const abortedError = () => new DOMException('Aborted', 'AbortError')

  const request = ((
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
    maybeCallback?: LockGrantedCallback<unknown>,
  ) => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback
    const signal = options?.signal

    if (signal?.aborted) {
      return Promise.reject(abortedError())
    }
    if (lockOptions?.rejectRequest?.(name, signal != null)) {
      return Promise.reject(new DOMException('Unavailable'))
    }

    return new Promise<unknown>((resolve, reject) => {
      let cancelled = false
      const onAbort = () => {
        cancelled = true
        reject(abortedError())
      }
      signal?.addEventListener('abort', onAbort)

      const run = async () => {
        if (cancelled || signal?.aborted) return
        const delayMs =
          name === REFRESH_LOCK ? (lockOptions?.delayGrantedCallbackMs?.(grantIndex++) ?? 0) : 0
        if (delayMs > 0) {
          await new Promise<void>((r) => {
            window.setTimeout(r, delayMs)
          })
          if (cancelled || signal?.aborted) return
        }
        held.add(name)
        try {
          resolve(await callback({ name } as Lock))
        } catch (error) {
          reject(error)
        } finally {
          held.delete(name)
          signal?.removeEventListener('abort', onAbort)
        }
      }

      const tail = (tails.get(name) ?? Promise.resolve()).then(run, run)
      tails.set(
        name,
        tail.then(
          () => undefined,
          () => undefined,
        ),
      )
    })
  }) as LockManager['request']
  return { request, isHeld: (name: string) => held.has(name) }
}

function createChannelHub(options?: { asyncDelivery?: boolean; delayMs?: number }) {
  const subscribers = new Set<(message: RefreshCoordinatorMessage) => void>()
  const asyncDelivery = options?.asyncDelivery ?? false
  const delayMs = options?.delayMs ?? 0

  return {
    createChannel(name: string): BroadcastChannelLike {
      void name
      let deliver: ((message: RefreshCoordinatorMessage) => void) | null = null
      const channel: BroadcastChannelLike = {
        onmessage: null,
        postMessage(message) {
          // Отложенная доставка предназначена только для подписчиков на момент отправки.
          const recipients = [...subscribers].filter((notify) => notify !== deliver)
          const send = () => {
            for (const notify of recipients) {
              if (subscribers.has(notify)) notify(message)
            }
          }
          // Как в спецификации: доставка другим контекстам не синхронна с postMessage.
          if (delayMs > 0) window.setTimeout(send, delayMs)
          else if (asyncDelivery) queueMicrotask(send)
          else send()
        },
        close() {
          if (deliver) subscribers.delete(deliver)
        },
      }
      deliver = (message: RefreshCoordinatorMessage) => {
        channel.onmessage?.({ data: message } as MessageEvent<RefreshCoordinatorMessage>)
      }
      subscribers.add(deliver)
      return channel
    },
  }
}

function createTab(
  refresh: (signal: AbortSignal) => Promise<AccessTokenResponse>,
  locks: Pick<LockManager, 'request'>,
  hub: ReturnType<typeof createChannelHub>,
  store: RefreshSharedStore,
  extras?: { waitTimeoutMs?: number },
) {
  return createRefreshCoordinator({
    refresh,
    locks,
    createChannel: hub.createChannel,
    store,
    waitTimeoutMs: extras?.waitTimeoutMs,
  })
}

describe('createRefreshCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs a single refresh when two tabs request at once', async () => {
    const refresh = vi.fn(async () => session('access-1'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()

    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const [a, b] = await Promise.all([tabA.requestRefresh(), tabB.requestRefresh()])

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.access_token).toBe('access-1')
    expect(b.access_token).toBe('access-1')

    tabA.dispose()
    tabB.dispose()
  })

  it.each([1, 2])(
    'starts one refresh after a completed broadcast with %i new tabs',
    async (tabCount) => {
      vi.useFakeTimers()
      const refresh = vi.fn(async () => session('after-reload'))
      const locks = createSerialLockManager()
      const hub = createChannelHub({ asyncDelivery: true })
      const store = createMemoryRefreshStore()
      store.writeMeta({
        kind: 'success',
        sessionEpoch: store.getEpoch(),
        opId: store.allocateOpId(),
        at: Date.now(),
      })

      const tabs = Array.from({ length: tabCount }, () => createTab(refresh, locks, hub, store))
      const pending = Promise.all(tabs.map((tab) => tab.requestRefresh()))
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(refresh).toHaveBeenCalledTimes(1)
        await expect(pending).resolves.toEqual(tabs.map(() => session('after-reload')))
      } finally {
        tabs.forEach((tab) => tab.dispose())
        await pending.catch(() => undefined)
      }
    },
  )

  it('refreshes when a peer broadcasts just before the new tab opens its channel', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => session('after-missed-broadcast'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore()
    const publisher = hub.createChannel('probe')
    const tab = createRefreshCoordinator({
      refresh,
      locks,
      store,
      createChannel: (name) => {
        const opId = store.allocateOpId()
        const sessionEpoch = store.getEpoch()
        store.writeMeta({ kind: 'success', sessionEpoch, opId, at: Date.now() })
        publisher.postMessage({
          v: 1,
          type: 'refresh-success',
          sessionEpoch,
          opId,
          ...session('before-channel-opened'),
        })
        return hub.createChannel(name)
      },
    })
    const pending = tab.requestRefresh()

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      await expect(pending).resolves.toEqual(session('after-missed-broadcast'))
    } finally {
      tab.dispose()
      publisher.close()
      await pending.catch(() => undefined)
    }
  })

  it('shares the leader result when publication races with opening a new channel', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => session('unexpected-second-post'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 80 })
    const store = createMemoryRefreshStore()
    const publisher = hub.createChannel('probe')
    let finishLeader!: () => void
    const leaderLock = locks.request(
      REFRESH_LOCK,
      () =>
        new Promise<void>((resolve) => {
          finishLeader = resolve
        }),
    )
    await vi.advanceTimersByTimeAsync(0)
    const opId = store.allocateOpId()
    const sessionEpoch = store.getEpoch()
    const publish = () => {
      store.writeMeta({ kind: 'success', sessionEpoch, opId, at: Date.now() })
      publisher.postMessage({
        v: 1,
        type: 'refresh-success',
        sessionEpoch,
        opId,
        ...session('leader-result'),
      })
      finishLeader()
    }

    const tab = createRefreshCoordinator({
      refresh,
      locks,
      store,
      createChannel: (name) => {
        const channel = hub.createChannel(name)
        // Другая вкладка может начать публикацию сразу, если блокировка свободна.
        if (locks.isHeld(CHANNEL_LOCK)) void locks.request(CHANNEL_LOCK, publish)
        else publish()
        return channel
      },
    })
    const pending = tab.requestRefresh()
    void pending.catch(() => undefined)

    try {
      await vi.advanceTimersByTimeAsync(80)
      await expect(pending).resolves.toEqual(session('leader-result'))
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      finishLeader()
      await leaderLock
      tab.dispose()
      publisher.close()
      await pending.catch(() => undefined)
    }
  })

  it('keeps the result unpublished while another tab is setting up its channel', async () => {
    vi.useFakeTimers()
    let resolveHttp!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          resolveHttp = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const leader = createTab(refresh, locks, hub, store)
    const pending = leader.requestRefresh()
    let finishSetup!: () => void

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      const setup = locks.request(
        CHANNEL_LOCK,
        () =>
          new Promise<void>((resolve) => {
            finishSetup = resolve
          }),
      )
      await vi.advanceTimersByTimeAsync(0)
      resolveHttp(session('leader-result'))
      await vi.advanceTimersByTimeAsync(0)
      expect(store.readMeta()).toBeNull()

      finishSetup()
      await setup
      await expect(pending).resolves.toEqual(session('leader-result'))
      expect(store.readMeta()?.kind).toBe('success')
    } finally {
      finishSetup?.()
      leader.dispose()
      await pending.catch(() => undefined)
    }
  })

  it('keeps refresh and session changes working if channel setup cannot acquire its lock', async () => {
    vi.useFakeTimers()
    const locks = createSerialLockManager({ rejectRequest: (name) => name === CHANNEL_LOCK })
    const refresh = vi.fn(async () => {
      expect(locks.isHeld(REFRESH_LOCK)).toBe(true)
      return session('local-result')
    })
    const store = createMemoryRefreshStore()
    const createChannel = vi.fn(createChannelHub().createChannel)
    const tab = createRefreshCoordinator({ refresh, locks, store, createChannel })
    store.writeMeta({
      kind: 'success',
      sessionEpoch: store.getEpoch(),
      opId: store.allocateOpId(),
      at: Date.now(),
    })

    try {
      const pending = tab.requestRefresh()
      void pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      await expect(pending).resolves.toEqual(session('local-result'))
      expect(createChannel).not.toHaveBeenCalled()

      const editCookie = vi.fn(async () => {
        expect(locks.isHeld(REFRESH_LOCK)).toBe(true)
      })
      await tab.withSessionChange('logout', editCookie)
      await tab.withSessionChange('account_switch', editCookie)
      await tab.cancel()
      expect(editCookie).toHaveBeenCalledTimes(2)
      expect(store.getEpoch()).toBe(3)
      expect(store.readMeta()).toBeNull()
      await expect(tab.requestRefresh()).resolves.toEqual(session('local-result'))
      expect(refresh).toHaveBeenCalledTimes(2)
    } finally {
      tab.dispose()
    }
  })

  it.each(['lock', 'broadcast'])(
    'returns the successful HTTP refresh locally when %s fails during publication',
    async (failure) => {
      vi.useFakeTimers()
      let failPublication = true
      const locks = createSerialLockManager({
        rejectRequest: (name, hasSignal) =>
          failure === 'lock' && failPublication && name === CHANNEL_LOCK && hasSignal,
      })
      const refresh = vi.fn(async () => session('local-result'))
      const followerRefresh = vi.fn(async () => session('follower-result'))
      const store = createMemoryRefreshStore()
      const hub = createChannelHub({ asyncDelivery: true })
      const createChannel = (name: string) => {
        const channel = hub.createChannel(name)
        const postMessage = channel.postMessage.bind(channel)
        channel.postMessage = (message) => {
          if (failure === 'broadcast' && message.type === 'refresh-success') {
            throw new DOMException('Unavailable')
          }
          postMessage(message)
        }
        return channel
      }
      const leader = createRefreshCoordinator({ refresh, locks, store, createChannel })
      const follower = createTab(followerRefresh, locks, hub, store)
      const heard = vi.fn()
      leader.subscribeSuccess(heard)

      try {
        await expect(leader.requestRefresh()).resolves.toEqual(session('local-result'))
        expect(refresh).toHaveBeenCalledTimes(1)
        expect(heard).toHaveBeenCalledWith(session('local-result'), 0)
        expect(store.readMeta()).toBeNull()

        failPublication = false
        const pending = follower.requestRefresh()
        void pending.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(0)
        expect(followerRefresh).toHaveBeenCalledTimes(1)
        await expect(pending).resolves.toEqual(session('follower-result'))
      } finally {
        follower.dispose()
        leader.dispose()
      }
    },
  )

  it('cancels publication of a completed HTTP response when logout wins', async () => {
    vi.useFakeTimers()
    let resolveHttp!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          resolveHttp = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const leader = createTab(refresh, locks, hub, store)
    const heard = vi.fn()
    leader.subscribeSuccess(heard)
    const pending = leader.requestRefresh()
    const cancelled = expect(pending).rejects.toBeInstanceOf(RefreshCancelledError)
    let finishSetup!: () => void

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(refresh).toHaveBeenCalledTimes(1)
      const setup = locks.request(
        CHANNEL_LOCK,
        () =>
          new Promise<void>((resolve) => {
            finishSetup = resolve
          }),
      )
      await vi.advanceTimersByTimeAsync(0)
      resolveHttp(session('obsolete-result'))
      await vi.advanceTimersByTimeAsync(0)
      expect(store.readMeta()).toBeNull()

      await leader.withSessionChange('logout', async () => undefined)
      await cancelled
      finishSetup()
      await setup
      await vi.advanceTimersByTimeAsync(0)
      expect(store.getEpoch()).toBe(1)
      expect(store.readMeta()).toBeNull()
      expect(heard).not.toHaveBeenCalled()
    } finally {
      finishSetup?.()
      leader.dispose()
      await pending.catch(() => undefined)
    }
  })

  it('waits for a success published while registering the new channel handler', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => session('unexpected-refresh'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 80 })
    const store = createMemoryRefreshStore()
    const publisher = hub.createChannel('probe')
    const tab = createRefreshCoordinator({
      refresh,
      locks,
      store,
      createChannel: (name) => {
        const channel = hub.createChannel(name)
        let handler: BroadcastChannelLike['onmessage'] = null
        Object.defineProperty(channel, 'onmessage', {
          get: () => handler,
          set(next: BroadcastChannelLike['onmessage']) {
            handler = next
            if (!next) return
            const opId = store.allocateOpId()
            const sessionEpoch = store.getEpoch()
            store.writeMeta({ kind: 'success', sessionEpoch, opId, at: Date.now() })
            publisher.postMessage({
              v: 1,
              type: 'refresh-success',
              sessionEpoch,
              opId,
              ...session('received-at-startup'),
            })
          },
        })
        return channel
      },
    })
    const pending = tab.requestRefresh()

    try {
      await vi.advanceTimersByTimeAsync(80)
      await expect(pending).resolves.toEqual(session('received-at-startup'))
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      tab.dispose()
      publisher.close()
      await pending.catch(() => undefined)
    }
  })

  it('waits for a queued broadcast if both tabs were subscribed before the refresh', async () => {
    vi.useFakeTimers()
    const refresh = vi.fn(async () => session('shared-success'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 80 })
    const store = createMemoryRefreshStore()
    const leader = createTab(refresh, locks, hub, store)
    const follower = createTab(refresh, locks, hub, store)

    await leader.requestRefresh()
    const pending = follower.requestRefresh()
    try {
      await vi.advanceTimersByTimeAsync(80)
      await expect(pending).resolves.toEqual(session('shared-success'))
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      follower.dispose()
      leader.dispose()
      await pending.catch(() => undefined)
    }
  })

  it('still runs a single refresh when BroadcastChannel delivery is async', async () => {
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore()

    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    releaseRefresh(session('access-async'))
    const [a, b] = await Promise.all([pendingA, pendingB])

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.access_token).toBe('access-async')
    expect(b.access_token).toBe('access-async')

    tabA.dispose()
    tabB.dispose()
  })

  it('keeps one POST after account_switch when tabs share sessionEpoch', async () => {
    const refresh = vi.fn(async () => session('after-switch'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore(0)

    const tabA = createTab(refresh, locks, hub, store)
    await tabA.cancel('account_switch')
    expect(tabA.getSessionEpoch()).toBe(1)
    expect(store.getEpoch()).toBe(1)

    // Новая вкладка читает общий epoch, а не локальный 0.
    const tabB = createTab(refresh, locks, hub, store)
    expect(tabB.getSessionEpoch()).toBe(1)

    const [a, b] = await Promise.all([tabA.requestRefresh(), tabB.requestRefresh()])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.access_token).toBe('after-switch')
    expect(b.access_token).toBe('after-switch')

    tabA.dispose()
    tabB.dispose()
  })

  it('delivers success to listeners for local and remote refresh', async () => {
    const refresh = vi.fn(async () => session('access-2'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const localHeard: string[] = []
    const remoteHeard: string[] = []

    const leader = createTab(refresh, locks, hub, store)
    const follower = createTab(refresh, locks, hub, store)
    leader.subscribeSuccess((next) => {
      localHeard.push(next.access_token)
    })
    follower.subscribeSuccess((next) => {
      remoteHeard.push(next.access_token)
    })

    await leader.requestRefresh()
    await vi.waitFor(() => {
      expect(localHeard).toEqual(['access-2'])
      expect(remoteHeard).toEqual(['access-2'])
    })
    expect(refresh).toHaveBeenCalledTimes(1)

    leader.dispose()
    follower.dispose()
  })

  it('cancel aborts the in-flight refresh signal and remote tab adopts epoch', async () => {
    const signals: AbortSignal[] = []
    let resolveRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      (signal: AbortSignal) =>
        new Promise<AccessTokenResponse>((resolve) => {
          signals.push(signal)
          resolveRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const leader = createTab(refresh, locks, hub, store)
    const follower = createTab(refresh, locks, hub, store)
    const invalidated = vi.fn()
    follower.subscribeInvalidated(invalidated)

    const pending = leader.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    await leader.cancel('logout')
    await expect(pending).rejects.toBeInstanceOf(RefreshCancelledError)
    expect(signals[0]?.aborted).toBe(true)

    await vi.waitFor(() => expect(invalidated).toHaveBeenCalled())
    expect(follower.getSessionEpoch()).toBe(leader.getSessionEpoch())

    resolveRefresh(session('late-token'))
    await Promise.resolve()
    expect(store.readMeta()).toBeNull()

    leader.dispose()
    follower.dispose()
  })

  it('ignores a late session-cancelled that would wipe a newer success', async () => {
    const refresh = vi.fn(async () => session('fresh'))
    const locks = createSerialLockManager()
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore()
    const tab = createTab(refresh, locks, hub, store)

    await tab.cancel('logout')
    await tab.requestRefresh()
    expect(store.readMeta()?.kind).toBe('success')

    // Запоздалый cancel той же эпохи не должен сбросить свежий outcome.
    const channel = hub.createChannel('probe')
    channel.postMessage({ v: 1, type: 'session-cancelled', sessionEpoch: tab.getSessionEpoch() })
    await Promise.resolve()
    expect(store.readMeta()?.kind).toBe('success')

    tab.dispose()
    channel.close()
  })

  it('ignores a late refresh-success with an older opId', async () => {
    let nowMs = 1_000
    const refresh = vi
      .fn<(signal: AbortSignal) => Promise<AccessTokenResponse>>()
      .mockResolvedValueOnce(session('first'))
      .mockResolvedValueOnce(session('second'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tab = createRefreshCoordinator({
      refresh,
      locks,
      createChannel: hub.createChannel,
      store,
      now: () => nowMs,
      recentSuccessMs: 5_000,
    })
    const heard: string[] = []
    tab.subscribeSuccess((s) => heard.push(s.access_token))

    await tab.requestRefresh()
    nowMs += 6_000
    await tab.requestRefresh()
    expect(heard.at(-1)).toBe('second')

    const channel = hub.createChannel('probe')
    channel.postMessage({
      v: 1,
      type: 'refresh-success',
      sessionEpoch: tab.getSessionEpoch(),
      opId: 1,
      token_type: 'Bearer',
      access_token: 'stale-late',
      expires_in: 900,
    })
    await Promise.resolve()
    expect(heard.at(-1)).toBe('second')
    expect(heard).not.toContain('stale-late')

    tab.dispose()
    channel.close()
  })

  it('withSessionChange waits for the lock and only then publishes a new epoch', async () => {
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const pendingRefresh = tabB.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    let epochInsideLock = -1
    const logoutPending = tabA.withSessionChange('logout', async () => {
      epochInsideLock = store.getEpoch()
    })

    await Promise.resolve()
    expect(store.getEpoch()).toBe(0)
    expect(epochInsideLock).toBe(-1)

    releaseRefresh(session('from-b'))
    await expect(pendingRefresh).resolves.toMatchObject({ access_token: 'from-b' })
    await logoutPending
    expect(epochInsideLock).toBe(1)
    expect(store.getEpoch()).toBe(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('skips queued logout and cleanup when another tab publishes a newer session', async () => {
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 200 })
    const store = createMemoryRefreshStore()
    const refresh = vi.fn(async () => session('peer'))
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)
    const oldEpoch = tabA.getSessionEpoch()
    let release!: () => void
    let entered!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const acquired = new Promise<void>((resolve) => {
      entered = resolve
    })
    const holding = locks.request(REFRESH_LOCK, async () => {
      entered()
      await barrier
    })
    await acquired

    const switchPending = tabB.withSessionChange('account_switch', async () => undefined)
    // Обе операции A встают в очередь до смены эпохи, но после входа B.
    await Promise.resolve()
    await Promise.resolve()
    const logout = vi.fn(async () => undefined)
    const explicit = tabA.withSessionChange('logout', logout, oldEpoch).catch((error) => error)
    const cleanup = tabA.withCurrentSession(oldEpoch, logout)
    expect(store.getEpoch()).toBe(oldEpoch)

    release()
    await holding
    await switchPending
    await expect(explicit).resolves.toBeInstanceOf(RefreshCancelledError)
    await cleanup
    expect(logout).not.toHaveBeenCalled()
    expect(store.getEpoch()).toBe(oldEpoch + 1)

    tabA.dispose()
    tabB.dispose()
  })

  it('notifies final-failure listeners for local and remote tabs', async () => {
    const refresh = vi.fn(async () => {
      throw new ApiError(401, 'unauthorized', 'refresh rejected')
    })
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const leader = createTab(refresh, locks, hub, store)
    const follower = createTab(refresh, locks, hub, store)
    const localFinal = vi.fn()
    const remoteFinal = vi.fn()
    leader.subscribeFinalFailure(localFinal)
    follower.subscribeFinalFailure(remoteFinal)

    await expect(leader.requestRefresh()).rejects.toBeInstanceOf(RefreshFinalError)
    await vi.waitFor(() => {
      expect(localFinal).toHaveBeenCalled()
      expect(remoteFinal).toHaveBeenCalled()
    })

    leader.dispose()
    follower.dispose()
  })

  it('does not persist access JWT in the shared store meta', async () => {
    const refresh = vi.fn(async () => session('secret-jwt'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tab = createTab(refresh, locks, hub, store)

    await tab.requestRefresh()
    expect(JSON.stringify(store.readMeta())).not.toContain('secret-jwt')

    tab.dispose()
  })

  it('uses a shared opId so a new tab does not drop a fresh success', async () => {
    let nowMs = 1_000
    const refresh = vi
      .fn<(signal: AbortSignal) => Promise<AccessTokenResponse>>()
      .mockResolvedValueOnce(session('a1'))
      .mockResolvedValueOnce(session('a2'))
      .mockResolvedValueOnce(session('b1'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const opts = {
      refresh,
      locks,
      createChannel: hub.createChannel,
      store,
      now: () => nowMs,
      recentSuccessMs: 5_000,
    }
    const tabA = createRefreshCoordinator(opts)
    const heardB: string[] = []

    await tabA.requestRefresh()
    nowMs += 6_000
    await tabA.requestRefresh()
    expect(store.readMeta()?.opId).toBe(2)

    nowMs += 6_000
    const tabB = createRefreshCoordinator(opts)
    tabB.subscribeSuccess((s) => heardB.push(s.access_token))
    const result = await tabB.requestRefresh()
    expect(result.access_token).toBe('b1')
    expect(heardB).toEqual(['b1'])
    expect(store.readMeta()?.opId).toBe(3)

    tabA.dispose()
    tabB.dispose()
  })

  it('waits for a BroadcastChannel success delayed beyond 50ms without a second POST', async () => {
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 80 })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    releaseRefresh(session('shared-late-bc'))

    const [a, b] = await Promise.all([pendingA, pendingB])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.access_token).toBe('shared-late-bc')
    expect(b.access_token).toBe('shared-late-bc')

    tabA.dispose()
    tabB.dispose()
  })

  it('timeout aborts a queued lock wait so a late grant does not POST', async () => {
    let releaseLeader!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseLeader = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()

    const leader = createTab(refresh, locks, hub, store, { waitTimeoutMs: 5_000 })
    const waiter = createTab(refresh, locks, hub, store, { waitTimeoutMs: 30 })

    const leaderPending = leader.requestRefresh()
    const waiterPending = waiter.requestRefresh()
    // Подписываемся до таймаута, иначе Vitest видит unhandled rejection.
    const waiterRejected = expect(waiterPending).rejects.toBeInstanceOf(RefreshTimeoutError)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waiterRejected

    releaseLeader(session('leader-done'))
    await expect(leaderPending).resolves.toMatchObject({ access_token: 'leader-done' })
    // После таймаута waiter не должен стартовать свой POST, когда lock освободится.
    await Promise.resolve()
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)

    leader.dispose()
    waiter.dispose()
  })

  it('final 401 is shared: one POST, both tabs fail without a second refresh', async () => {
    const refresh = vi.fn(async () => {
      throw new ApiError(401, 'unauthorized', 'refresh rejected')
    })
    // Callback B стартует с задержкой: 401 от A доходит, пока B ещё только в очереди (opId уже выделен).
    const locks = createSerialLockManager({
      delayGrantedCallbackMs: (grantIndex) => (grantIndex === 1 ? 30 : 0),
    })
    const hub = createChannelHub({ asyncDelivery: true })
    const store = createMemoryRefreshStore()

    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)
    const finalA = vi.fn()
    const finalB = vi.fn()
    tabA.subscribeFinalFailure(finalA)
    tabB.subscribeFinalFailure(finalB)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    const settled = Promise.allSettled([pendingA, pendingB])
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // Дать async BC доставить 401 на B до её lock-callback.
    await vi.waitFor(() => expect(finalB).toHaveBeenCalledTimes(1))

    const [a, b] = await settled

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.status).toBe('rejected')
    expect(b.status).toBe('rejected')
    if (a.status === 'rejected') expect(a.reason).toBeInstanceOf(RefreshFinalError)
    if (b.status === 'rejected') expect(b.reason).toBeInstanceOf(RefreshFinalError)
    expect(finalA).toHaveBeenCalledTimes(1)
    expect(finalB).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('lets the waiting tab refresh after a temporary leader failure', async () => {
    const refresh = vi
      .fn<(signal: AbortSignal) => Promise<AccessTokenResponse>>()
      .mockRejectedValueOnce(new Error('leader_tab_crashed'))
      .mockResolvedValueOnce(session('recovered'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()

    const leader = createTab(refresh, locks, hub, store)
    const waiter = createTab(refresh, locks, hub, store)

    const leaderPending = leader.requestRefresh()
    const waiterPending = waiter.requestRefresh()

    await expect(leaderPending).rejects.toThrow('leader_tab_crashed')
    await expect(waiterPending).resolves.toMatchObject({ access_token: 'recovered' })
    expect(refresh).toHaveBeenCalledTimes(2)

    leader.dispose()
    waiter.dispose()
  })

  it('rejects a queued refresh that still holds the old epoch after account switch', async () => {
    let releaseBlocker!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(async () => session('old-account'))
    const baseLocks = createSerialLockManager()
    let lockRequests = 0
    const locks: Pick<LockManager, 'request'> = {
      request: ((...args: Parameters<LockManager['request']>) => {
        if (args[0] === REFRESH_LOCK) lockRequests += 1
        return (
          baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>
        )(...args)
      }) as LockManager['request'],
    }
    // session-cancelled доходит после того, как B уже взяла lock со старой эпохой.
    const hub = createChannelHub({ delayMs: 30 })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)
    const tabBlocker = createTab(refresh, locks, hub, store)
    const heardB: string[] = []

    await tabB.requestRefresh()
    const postsAfterSeed = refresh.mock.calls.length
    tabB.subscribeSuccess((s) => heardB.push(s.access_token))
    // Убираем shared meta, иначе blocker будет ждать JWT лидера вместо своего POST.
    store.writeMeta(null)

    refresh.mockImplementation(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseBlocker = resolve
        }),
    )
    const blockerPending = tabBlocker.requestRefresh()
    await vi.waitFor(() => expect(typeof releaseBlocker).toBe('function'))
    const lockRequestsAfterBlocker = lockRequests

    // A первой в очереди после blocker; B следом со старой эпохой (store ещё 0).
    const switchPending = tabA.withSessionChange('account_switch', async () => {
      /* cookie уже сменена под lock */
    })
    await vi.waitFor(() => expect(lockRequests).toBe(lockRequestsAfterBlocker + 1))
    const staleRefresh = tabB.requestRefresh()
    expect(tabB.getSessionEpoch()).toBe(0)

    releaseBlocker(session('blocker'))
    await blockerPending
    await switchPending
    expect(store.getEpoch()).toBe(1)

    await expect(staleRefresh).rejects.toBeInstanceOf(RefreshCancelledError)
    expect(heardB).not.toContain('old-account')
    expect(refresh.mock.calls.length).toBe(postsAfterSeed + 1)

    tabA.dispose()
    tabB.dispose()
    tabBlocker.dispose()
  })

  it('keeps a refresh for the new epoch when a delayed session-cancelled arrives', async () => {
    vi.useFakeTimers()
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 1_000 })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)
    const invalidated = vi.fn()
    tabB.subscribeInvalidated(invalidated)
    await vi.advanceTimersByTimeAsync(0)

    await tabA.withSessionChange('account_switch', async () => undefined)
    expect(store.getEpoch()).toBe(1)

    const pendingB = tabB.requestRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(tabB.getSessionEpoch()).toBe(1)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(invalidated).toHaveBeenCalledTimes(1)

    releaseRefresh(session('new-epoch'))
    await expect(pendingB).resolves.toMatchObject({ access_token: 'new-epoch' })
    expect(invalidated).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('ignores a delayed final 401 from an older opId during a newer refresh', async () => {
    let nowMs = 1_000
    let releaseSecond!: (value: AccessTokenResponse) => void
    const refresh = vi
      .fn<(signal: AbortSignal) => Promise<AccessTokenResponse>>()
      .mockResolvedValueOnce(session('first'))
      .mockImplementationOnce(
        () =>
          new Promise<AccessTokenResponse>((resolve) => {
            releaseSecond = resolve
          }),
      )
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tab = createRefreshCoordinator({
      refresh,
      locks,
      createChannel: hub.createChannel,
      store,
      now: () => nowMs,
      recentSuccessMs: 5_000,
    })
    const finalFailure = vi.fn()
    tab.subscribeFinalFailure(finalFailure)

    await tab.requestRefresh()
    expect(store.readMeta()?.opId).toBe(1)

    nowMs += 6_000
    const pending = tab.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))

    const probe = hub.createChannel('probe')
    probe.postMessage({
      v: 1,
      type: 'refresh-failure',
      sessionEpoch: tab.getSessionEpoch(),
      opId: 1,
      status: 401,
      final: true,
    })
    await Promise.resolve()

    releaseSecond(session('second-ok'))
    await expect(pending).resolves.toMatchObject({ access_token: 'second-ok' })
    expect(finalFailure).not.toHaveBeenCalled()

    tab.dispose()
    probe.close()
  })

  it('waits for leader JWT after cache TTL without a second POST', async () => {
    vi.useFakeTimers()
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    const hub = createChannelHub({ delayMs: 5_200 })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    releaseRefresh(session('leader-after-ttl'))

    await vi.advanceTimersByTimeAsync(5_200)
    const [a, b] = await Promise.all([pendingA, pendingB])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.access_token).toBe('leader-after-ttl')
    expect(b.access_token).toBe('leader-after-ttl')

    tabA.dispose()
    tabB.dispose()
  }, 15_000)

  it('waits for leader JWT when lock callback itself starts after cache TTL', async () => {
    let nowMs = 1_000
    let releaseRefresh!: (value: AccessTokenResponse) => void
    let releaseSecondGrant!: () => void
    const secondGrantGate = new Promise<void>((resolve) => {
      releaseSecondGrant = resolve
    })
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const baseLocks = createSerialLockManager()
    let grantIndex = 0
    const locks: Pick<LockManager, 'request'> = {
      request: ((...args: Parameters<LockManager['request']>) => {
        const idx = args[0] === REFRESH_LOCK ? grantIndex++ : -1
        if (idx !== 1) {
          return (
            baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>
          )(...args)
        }
        // Второй grant: ждём явное освобождение после истечения TTL.
        return secondGrantGate.then(() =>
          (baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>)(
            ...args,
          ),
        )
      }) as LockManager['request'],
    }
    // JWT доезжает уже после старта callback B.
    const hub = createChannelHub({ delayMs: 40 })
    const store = createMemoryRefreshStore()
    const opts = {
      refresh,
      locks,
      createChannel: hub.createChannel,
      store,
      now: () => nowMs,
      recentSuccessMs: 5_000,
    }
    const tabA = createRefreshCoordinator(opts)
    const tabB = createRefreshCoordinator(opts)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    releaseRefresh(session('leader-late-lock'))
    await expect(pendingA).resolves.toMatchObject({ access_token: 'leader-late-lock' })

    nowMs += 5_200
    releaseSecondGrant()
    await expect(pendingB).resolves.toMatchObject({ access_token: 'leader-late-lock' })
    expect(refresh).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('adopts leader final 401 when lock callback starts after failure TTL', async () => {
    let nowMs = 1_000
    let releaseSecondGrant!: () => void
    const secondGrantGate = new Promise<void>((resolve) => {
      releaseSecondGrant = resolve
    })
    const refresh = vi.fn(async () => {
      throw new ApiError(401, 'unauthorized', 'refresh rejected')
    })
    const baseLocks = createSerialLockManager()
    let grantIndex = 0
    const locks: Pick<LockManager, 'request'> = {
      request: ((...args: Parameters<LockManager['request']>) => {
        const idx = args[0] === REFRESH_LOCK ? grantIndex++ : -1
        if (idx !== 1) {
          return (
            baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>
          )(...args)
        }
        return secondGrantGate.then(() =>
          (baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>)(
            ...args,
          ),
        )
      }) as LockManager['request'],
    }
    // BC намеренно не успевает: B должна принять 401 из store после TTL по правилу очереди.
    const hub = createChannelHub({ delayMs: 60_000 })
    const store = createMemoryRefreshStore()
    const opts = {
      refresh,
      locks,
      createChannel: hub.createChannel,
      store,
      now: () => nowMs,
      recentFinalFailureMs: 5_000,
    }
    const tabA = createRefreshCoordinator(opts)
    const tabB = createRefreshCoordinator(opts)
    const finalA = vi.fn()
    const finalB = vi.fn()
    tabA.subscribeFinalFailure(finalA)
    tabB.subscribeFinalFailure(finalB)

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    const settled = Promise.allSettled([pendingA, pendingB])
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await expect(pendingA).rejects.toBeInstanceOf(RefreshFinalError)
    expect(finalA).toHaveBeenCalledTimes(1)
    expect(finalB).not.toHaveBeenCalled()
    expect(store.readMeta()?.kind).toBe('failure')

    nowMs += 5_200
    releaseSecondGrant()
    const [a, b] = await settled
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(a.status).toBe('rejected')
    expect(b.status).toBe('rejected')
    if (a.status === 'rejected') expect(a.reason).toBeInstanceOf(RefreshFinalError)
    if (b.status === 'rejected') expect(b.reason).toBeInstanceOf(RefreshFinalError)
    expect(finalA).toHaveBeenCalledTimes(1)
    expect(finalB).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('times out waiting for a vanished leader JWT without issuing another POST', async () => {
    vi.useFakeTimers()
    let releaseRefresh!: (value: AccessTokenResponse) => void
    const refresh = vi.fn(
      () =>
        new Promise<AccessTokenResponse>((resolve) => {
          releaseRefresh = resolve
        }),
    )
    const locks = createSerialLockManager()
    // Лидер «закрылся»: BC никогда не доставит JWT.
    const hub = createChannelHub({ delayMs: 60_000 })
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store, { waitTimeoutMs: 15_000 })
    const tabB = createTab(refresh, locks, hub, store, { waitTimeoutMs: 1_000 })

    const pendingA = tabA.requestRefresh()
    const pendingB = tabB.requestRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    releaseRefresh(session('leader-gone'))

    const waiterRejected = expect(pendingB).rejects.toBeInstanceOf(RefreshTimeoutError)
    await vi.advanceTimersByTimeAsync(1_000)
    await waiterRejected
    await expect(pendingA).resolves.toMatchObject({ access_token: 'leader-gone' })
    expect(refresh).toHaveBeenCalledTimes(1)

    tabA.dispose()
    tabB.dispose()
  })

  it('force refresh bypasses recent success cache and POSTs again', async () => {
    const refresh = vi
      .fn()
      .mockResolvedValueOnce(session('cached'))
      .mockResolvedValueOnce(session('forced'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tab = createTab(refresh, locks, hub, store)

    await expect(tab.requestRefresh()).resolves.toMatchObject({ access_token: 'cached' })
    await expect(tab.requestRefresh()).resolves.toMatchObject({ access_token: 'cached' })
    expect(refresh).toHaveBeenCalledTimes(1)

    await expect(tab.requestRefresh({ force: true })).resolves.toMatchObject({
      access_token: 'forced',
    })
    expect(refresh).toHaveBeenCalledTimes(2)

    tab.dispose()
  })

  describe('rejectedAccessToken', () => {
    it('skips a fresh local cache holding the rejected token', async () => {
      const refresh = vi
        .fn()
        .mockResolvedValueOnce(session('rejected'))
        .mockResolvedValueOnce(session('rotated'))
      const tab = createTab(
        refresh,
        createSerialLockManager(),
        createChannelHub(),
        createMemoryRefreshStore(),
      )

      await expect(tab.requestRefresh()).resolves.toMatchObject({ access_token: 'rejected' })
      await expect(
        tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'rejected' }),
      ).resolves.toMatchObject({ access_token: 'rotated' })
      expect(refresh).toHaveBeenCalledTimes(2)

      // Кэш с другим токеном переиспользуется как раньше.
      await expect(
        tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'rejected' }),
      ).resolves.toMatchObject({ access_token: 'rotated' })
      expect(refresh).toHaveBeenCalledTimes(2)

      tab.dispose()
    })

    it('skips the rejected token broadcast by a neighbour tab', async () => {
      const refresh = vi
        .fn()
        .mockResolvedValueOnce(session('rejected'))
        .mockResolvedValueOnce(session('rotated'))
      const locks = createSerialLockManager()
      const hub = createChannelHub()
      const store = createMemoryRefreshStore()
      const leader = createTab(refresh, locks, hub, store)
      const follower = createTab(refresh, locks, hub, store)

      await leader.requestRefresh()
      // Без опции follower взял бы JWT лидера без POST.
      await expect(
        follower.requestRefreshForEpoch(0, { rejectedAccessToken: 'rejected' }),
      ).resolves.toMatchObject({ access_token: 'rotated' })
      expect(refresh).toHaveBeenCalledTimes(2)

      leader.dispose()
      follower.dispose()
    })

    it('does not take the rejected token from a joined in-flight refresh', async () => {
      const refresh = vi
        .fn()
        .mockResolvedValueOnce(session('rejected'))
        .mockResolvedValueOnce(session('rotated'))
      const tab = createTab(
        refresh,
        createSerialLockManager(),
        createChannelHub(),
        createMemoryRefreshStore(),
      )
      await tab.requestRefresh()

      // Обычный запрос уже в полёте и вернёт отклонённый токен из кэша.
      const plain = tab.requestRefreshForEpoch(0)
      const replacing = tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'rejected' })

      await expect(plain).resolves.toMatchObject({ access_token: 'rejected' })
      await expect(replacing).resolves.toMatchObject({ access_token: 'rotated' })
      expect(refresh).toHaveBeenCalledTimes(2)

      tab.dispose()
    })

    it('joins an in-flight refresh that yields a different token without a second POST', async () => {
      let release: (value: AccessTokenResponse) => void = () => undefined
      const refresh = vi.fn(
        () =>
          new Promise<AccessTokenResponse>((resolve) => {
            release = resolve
          }),
      )
      const tab = createTab(
        refresh,
        createSerialLockManager(),
        createChannelHub(),
        createMemoryRefreshStore(),
      )

      const first = tab.requestRefresh()
      const replacing = tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'old' })
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      release(session('fresh'))

      await expect(first).resolves.toMatchObject({ access_token: 'fresh' })
      await expect(replacing).resolves.toMatchObject({ access_token: 'fresh' })
      expect(refresh).toHaveBeenCalledTimes(1)

      tab.dispose()
    })

    it('accepts the same JWT when a real refresh POST returns it', async () => {
      const refresh = vi.fn(async () => session('same-second-jwt'))
      const tab = createTab(
        refresh,
        createSerialLockManager(),
        createChannelHub(),
        createMemoryRefreshStore(),
      )

      await expect(
        tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'same-second-jwt' }),
      ).resolves.toMatchObject({ access_token: 'same-second-jwt' })
      expect(refresh).toHaveBeenCalledTimes(1)

      tab.dispose()
    })

    it('shares one POST that returns the rejected JWT for two concurrent recoveries', async () => {
      let release: (value: AccessTokenResponse) => void = () => undefined
      const refresh = vi.fn(
        () =>
          new Promise<AccessTokenResponse>((resolve) => {
            release = resolve
          }),
      )
      const tab = createTab(
        refresh,
        createSerialLockManager(),
        createChannelHub(),
        createMemoryRefreshStore(),
      )

      const first = tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'T' })
      const second = tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'T' })
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      release(session('T'))

      await expect(first).resolves.toMatchObject({ access_token: 'T' })
      await expect(second).resolves.toMatchObject({ access_token: 'T' })
      expect(refresh).toHaveBeenCalledTimes(1)

      tab.dispose()
    })

    it('does not refresh when the epoch already moved to another account', async () => {
      const refresh = vi.fn(async () => session('should-not-run'))
      const store = createMemoryRefreshStore()
      const tab = createTab(refresh, createSerialLockManager(), createChannelHub(), store)
      store.setEpoch(1)

      await expect(
        tab.requestRefreshForEpoch(0, { rejectedAccessToken: 'a-token' }),
      ).rejects.toBeInstanceOf(RefreshCancelledError)
      expect(refresh).not.toHaveBeenCalled()

      tab.dispose()
    })
  })

  it('rejects requestRefreshForEpoch without POST when shared epoch already moved', async () => {
    const refresh = vi.fn(async () => session('should-not-run'))
    const locks = createSerialLockManager()
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    expect(tabA.getSessionEpoch()).toBe(0)
    await tabB.withSessionChange('account_switch', async () => undefined)
    expect(store.getEpoch()).toBe(1)

    await expect(tabA.requestRefreshForEpoch(0)).rejects.toBeInstanceOf(RefreshCancelledError)
    expect(refresh).not.toHaveBeenCalled()

    tabA.dispose()
    tabB.dispose()
  })

  it('cancels requestRefreshForEpoch under lock when epoch moves before POST', async () => {
    const refresh = vi.fn(async () => session('should-not-run'))
    let releaseHold!: () => void
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve
    })
    const baseLocks = createSerialLockManager()
    let refreshLockGrants = 0
    const locks: Pick<LockManager, 'request'> = {
      request: ((...args: Parameters<LockManager['request']>) => {
        const name = args[0]
        const callback = (
          typeof args[1] === 'function' ? args[1] : args[2]
        ) as LockGrantedCallback<unknown>
        const options = typeof args[1] === 'function' ? undefined : args[1]
        if (name === REFRESH_LOCK && refreshLockGrants++ === 0) {
          return (
            baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>
          )(name, options as LockOptions, async (lock) => {
            await holdGate
            return callback(lock)
          })
        }
        return (
          baseLocks.request as (...a: Parameters<LockManager['request']>) => Promise<unknown>
        )(...args)
      }) as LockManager['request'],
    }
    const hub = createChannelHub()
    const store = createMemoryRefreshStore()
    const tabA = createTab(refresh, locks, hub, store)
    const tabB = createTab(refresh, locks, hub, store)

    const holdPending = locks.request(REFRESH_LOCK, async () => undefined)
    await Promise.resolve()
    const bumpPending = tabB.withSessionChange('account_switch', async () => undefined)
    await Promise.resolve()
    const pending = tabA.requestRefreshForEpoch(0)

    releaseHold()
    await bumpPending
    await expect(pending).rejects.toBeInstanceOf(RefreshCancelledError)
    expect(refresh).not.toHaveBeenCalled()
    await holdPending

    tabA.dispose()
    tabB.dispose()
  })
})
