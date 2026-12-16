import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import { buildOfflineShellSw } from './offlineShellSwSource'
import { openNotification } from '../features/notifications/usePushNavigation'

const event = {
  type: 'message',
  event_id: 'a0000000-0000-4000-8000-000000000001',
  user_id: 'b0000000-0000-4000-8000-000000000002',
  chat_id: 'c0000000-0000-4000-8000-000000000003',
  message_id: 'd0000000-0000-4000-8000-000000000004',
}
const scope = 'https://staging.tidingm.ru/app/'

function worker(owner: string | null | (() => string | null) = event.user_id, tryWarm = false) {
  const listeners = new Map<string, (input: unknown) => void>()
  const showNotification = vi.fn(async (title: string, options: NotificationOptions) => {
    void title
    void options
  })
  const openWindow = vi.fn(async (url: string) => {
    void url
  })
  const tab = {
    url: scope + 'profile',
    visibilityState: 'visible',
    focused: true,
    focus: vi.fn(async (...args: unknown[]) => {
      void args
    }),
    postMessage: vi.fn((data: unknown, ports: MessagePort[]) => {
      void data
      void ports
    }),
    navigate: vi.fn(async (url: string): Promise<{ focus: () => Promise<void> } | null> => {
      void url
      return { focus: tab.focus }
    }),
  }
  const matchAll = vi.fn(async () => [tab])
  const fake = {
    MessageChannel: tryWarm ? MessageChannel : undefined,
    indexedDB: {
      open() {
        const req = {
          onsuccess: () => {},
          result: {
            close() {},
            transaction() {
              const tx = {
                oncomplete: () => {},
                objectStore: () => ({
                  get: () => {
                    const value = typeof owner === 'function' ? owner() : owner
                    return { result: value ? { owner: value } : undefined }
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
    },
    addEventListener(type: string, handler: (event: unknown) => void) {
      listeners.set(type, handler)
    },
    clients: { matchAll, openWindow },
    registration: { scope, showNotification },
  }
  const source = buildOfflineShellSw({
    precacheUrls: ['/app/index.html'],
    cacheName: 'test',
    shellUrl: '/app/index.html',
  })
  new Function('self', source)(fake)
  async function dispatch(type: string, input: unknown) {
    const promises: Promise<unknown>[] = []
    listeners.get(type)!({
      waitUntil: (promise: Promise<unknown>) => promises.push(promise),
      data: { json: () => input },
      notification: { data: input, close: vi.fn() },
    })
    await Promise.all(promises)
  }
  return {
    showNotification,
    openWindow,
    matchAll,
    tab,
    push: (input: unknown) => dispatch('push', input),
    click: (input: unknown) => dispatch('notificationclick', input),
  }
}

describe('generated Tiding push worker and authenticated navigation', () => {
  it('shows only generic copy and prevents a second sound in a focused tab', async () => {
    const sw = worker()
    await sw.push({
      ...event,
      body: 'private text',
      name: 'private sender',
      url: 'https://elsewhere.test',
    })
    expect(sw.showNotification).toHaveBeenCalledExactlyOnceWith('Tiding', {
      body: 'Новое сообщение',
      tag: 'tiding:' + event.event_id,
      icon: scope + 'icons/icon-192-v2.png',
      data: event,
      silent: true,
    })
    await sw.click(event)
    expect(sw.tab.focus).toHaveBeenCalledOnce()
    expect(sw.openWindow).not.toHaveBeenCalled()
    const navigate = vi.fn()
    expect(sw.tab.navigate).toHaveBeenCalledOnce()
    const launch = new URL(sw.tab.navigate.mock.calls[0][0])
    expect(launch.origin + launch.pathname).toBe(scope)
    expect(launch.search).toBe('?notification=1')
    expect(openNotification(launch.hash, event.user_id, navigate, true)).toBe(true)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/chats/' + event.chat_id, { replace: true })
  })
  it('opens the original later message on a cold start; ignores external targets', async () => {
    const sw = worker()
    sw.matchAll.mockResolvedValue([])
    const reminder = { ...event, type: 'later', url: 'https://elsewhere.test/token' }
    await sw.push(reminder)
    expect(sw.showNotification).toHaveBeenCalledWith(
      'Tiding',
      expect.objectContaining({ body: 'Пора вернуться к сообщению' }),
    )
    expect(sw.showNotification.mock.calls[0][1]).not.toHaveProperty('silent')
    await sw.click(reminder)
    const url = new URL(sw.openWindow.mock.calls[0][0])
    expect(url.origin + url.pathname).toBe(scope)
    expect(url.search).toBe('?notification=1')
    const navigate = vi.fn()
    expect(openNotification(url.hash, 'another-user', navigate, true)).toBe(false)
    expect(openNotification(url.hash, event.user_id, navigate, true)).toBe(true)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/later', {
      replace: true,
      state: {
        laterChat: {
          chatId: event.chat_id,
          messageId: event.message_id,
          ownerId: event.user_id,
        },
      },
    })
  })
  it('focuses an acknowledged ready tab without reloading it', async () => {
    const sw = worker(event.user_id, true)
    sw.tab.postMessage.mockImplementationOnce((data, [port]) => {
      expect(data).toMatchObject({
        type: 'tiding:open-notification',
        hash: expect.stringContaining('#notification/message/'),
      })
      port.postMessage('tiding:notification-opened')
      port.close()
    })
    await sw.click(event)
    expect(sw.tab.focus).toHaveBeenCalledOnce()
    expect(sw.tab.navigate).not.toHaveBeenCalled()
    expect(sw.openWindow).not.toHaveBeenCalled()
  })

  it('uses a durable URL and cold fallback without any React message listener', async () => {
    const sw = worker(event.user_id, true)
    // An old app document ignores the offer; model the platform closing its port.
    sw.tab.postMessage.mockImplementationOnce((_data, [port]) => port.close())
    sw.tab.navigate.mockResolvedValue(null)
    await sw.click(event)
    expect(sw.tab.navigate).toHaveBeenCalledOnce()
    expect(sw.openWindow).toHaveBeenCalledExactlyOnceWith(sw.tab.navigate.mock.calls[0][0])
  })

  it('does not offer or navigate an old notification after the account changes while listing tabs', async () => {
    let owner = event.user_id
    const sw = worker(() => owner, true)
    sw.matchAll.mockImplementationOnce(async () => {
      owner = 'another-user'
      return [sw.tab]
    })
    await sw.click(event)
    expect(sw.tab.postMessage).not.toHaveBeenCalled()
    expect(sw.tab.navigate).not.toHaveBeenCalled()
    expect(sw.openWindow).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'does not navigate or focus any tab if the owner changed during the click handshake (ACK=%s)',
    async (ack) => {
      let owner: string | null = event.user_id
      const sw = worker(() => owner, true)
      sw.tab.postMessage.mockImplementationOnce((_data, [port]) => {
        owner = null
        if (ack) port.postMessage('tiding:notification-opened')
        port.close()
      })
      await sw.click(event)
      expect(sw.tab.postMessage).toHaveBeenCalledOnce()
      expect(sw.tab.focus).not.toHaveBeenCalled()
      expect(sw.tab.navigate).not.toHaveBeenCalled()
      expect(sw.openWindow).not.toHaveBeenCalled()
    },
  )

  it('does not open a new window when the owner changes during the existing-window fallback', async () => {
    let owner: string | null = event.user_id
    const sw = worker(() => owner)
    sw.tab.navigate.mockImplementationOnce(async () => {
      owner = null
      return null
    })
    await sw.click(event)
    expect(sw.tab.navigate).toHaveBeenCalledOnce()
    expect(sw.openWindow).not.toHaveBeenCalled()
  })

  it('does not navigate an already bootstrapping launch solely by changing its hash', async () => {
    const sw = worker()
    sw.tab.url = scope + '?notification=1#previous'
    await sw.click(event)
    expect(sw.tab.navigate).not.toHaveBeenCalled()
    expect(sw.openWindow).toHaveBeenCalledOnce()
  })

  it.each([null, 'another-user'])(
    'keeps userVisibleOnly without account content or navigation after logout (%s)',
    async (owner) => {
      const sw = worker(owner)
      await sw.push(event)
      await sw.click(event)
      expect(sw.showNotification).toHaveBeenCalledExactlyOnceWith('Tiding', {
        body: 'Уведомление недоступно',
        tag: 'tiding:unavailable',
        silent: true,
      })
      expect(sw.openWindow).not.toHaveBeenCalled()
      expect(sw.tab.navigate).not.toHaveBeenCalled()
    },
  )

  it('rechecks the marker after listing tabs if logout races with delivery', async () => {
    let owner: string | null = event.user_id
    const sw = worker(() => owner)
    sw.matchAll.mockImplementationOnce(async () => {
      owner = null
      return []
    })
    await sw.push(event)
    expect(sw.showNotification).toHaveBeenCalledExactlyOnceWith('Tiding', {
      body: 'Уведомление недоступно',
      tag: 'tiding:unavailable',
      silent: true,
    })
  })

  it('rejects invalid IDs, unknown types and malformed links', async () => {
    const sw = worker()
    await sw.push({ ...event, chat_id: '../../admin' })
    await sw.push({ ...event, type: 'other' })
    await sw.click({ ...event, event_id: 'invalid' })
    expect(sw.showNotification).toHaveBeenCalledTimes(2)
    for (const [, options] of sw.showNotification.mock.calls) {
      expect(options).toEqual({
        body: 'Уведомление недоступно',
        tag: 'tiding:unavailable',
        silent: true,
      })
    }
    expect(sw.tab.navigate).not.toHaveBeenCalled()
    const navigate = vi.fn()
    expect(
      openNotification(
        '#notification/later/' + event.user_id + '/not-uuid/' + event.message_id,
        event.user_id,
        navigate,
        true,
      ),
    ).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })
})
